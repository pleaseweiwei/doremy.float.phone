// lib/mixology/transfer.ts
// 独家特调 · 材料的离线搬运：导出成 JSON 文件、从 JSON 文件导入。
// 官网大厅之外的第二条路——备份、私下发给朋友、跨设备迁移都不用联网。
// 导入端同时兼容酒馆角色卡（SillyTavern V1/V2/V3 的 JSON 与 PNG），
// 读进来后映射成一张本地角色卡材料，开场白直接进 openings。

import { downloadFile } from "@/lib/download-utils";
import {
    MIX_SLOT_ORDER,
    createMixId,
    type MixCharacterCard,
    type MixMaterial,
    type MixMaterialKind,
    type MixRecipe,
    type MixSlotEntry,
} from "./types";
import { getMixMaterial, isMixBuiltinId, loadMixRecipes, MIX_CABINET_UPDATED_EVENT, saveMixMaterial, saveMixRecipe } from "./storage";
import { normalizeMixCardProfile } from "./card-freeform";

const FILE_MARK = "float-mixology-material";
const FILE_VERSION = 1;

/** PNG 卡的文本块关键字——自有格式，故意与酒馆卡（chara/ccv3）不同 */
const PNG_KEYWORD = "float-mixology-card";
/** 酒馆卡（SillyTavern V2/V3）在 PNG 文本块里的关键字，按优先级从高到低 */
const TAVERN_PNG_KEYWORDS = ["ccv3", "chara"];

type MixTransferFile = {
    mark: typeof FILE_MARK;
    version: number;
    material: MixMaterial;
};

function safeFileName(name: string): string {
    // 文件名里不能出现的字符统一换成下划线；中文保留
    const cleaned = name.replace(/[\\/:*?"<>|]/g, "_").trim();
    return cleaned || "material";
}


// ── PNG 卡：自有格式的图内嵌数据 ──────────────────────
// 数据以 base64 JSON 写进 PNG 的 tEXt 块（关键字 float-mixology-card），
// 图即是卡。解析时若发现酒馆系关键字（chara/ccv3）直接报错拒收。

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

function isPng(u8: Uint8Array): boolean {
    return PNG_SIG.every((b, i) => u8[i] === b);
}

/** 遍历 PNG 文本块，返回 keyword → 文本 的映射（tEXt 为 latin1，iTXt 未压缩段为 utf8） */
function readPngTextChunks(u8: Uint8Array): Map<string, string> {
    const out = new Map<string, string>();
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let offset = 8;
    while (offset + 12 <= u8.length) {
        const length = dv.getUint32(offset);
        const type = String.fromCharCode(u8[offset + 4], u8[offset + 5], u8[offset + 6], u8[offset + 7]);
        const data = u8.subarray(offset + 8, offset + 8 + length);
        if (type === "tEXt") {
            const sep = data.indexOf(0);
            if (sep > 0) {
                out.set(new TextDecoder().decode(data.subarray(0, sep)).toLowerCase(), new TextDecoder("latin1").decode(data.subarray(sep + 1)));
            }
        } else if (type === "iTXt") {
            const pos = data.indexOf(0);
            if (pos > 0) {
                const kw = new TextDecoder().decode(data.subarray(0, pos)).toLowerCase();
                const compressed = data[pos + 1];
                let cursor = pos + 3;
                cursor = data.indexOf(0, cursor) + 1; // 语言标签
                cursor = data.indexOf(0, cursor) + 1; // 翻译关键字
                if (compressed === 0 && cursor > 0) out.set(kw, new TextDecoder().decode(data.subarray(cursor)));
            }
        }
        if (type === "IEND") break;
        offset += 12 + length;
    }
    return out;
}

let _crcTable: Uint32Array | null = null;
function crc32(buf: Uint8Array): number {
    if (!_crcTable) {
        _crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            _crcTable[n] = c;
        }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ _crcTable[(crc ^ buf[i]) & 0xff];
    return (crc ^ 0xffffffff) >>> 0;
}

/** 在 IEND 前插入一个 tEXt 块 */
function insertPngTextChunk(u8: Uint8Array, keyword: string, text: string): Uint8Array {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let offset = 8;
    let iendOffset = -1;
    while (offset + 12 <= u8.length) {
        const length = dv.getUint32(offset);
        const type = String.fromCharCode(u8[offset + 4], u8[offset + 5], u8[offset + 6], u8[offset + 7]);
        if (type === "IEND") { iendOffset = offset; break; }
        offset += 12 + length;
    }
    if (iendOffset < 0) throw new Error("PNG 结构异常。");
    const kwBytes = new TextEncoder().encode(keyword);
    const textBytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff); // base64 是纯 ASCII
    const payload = new Uint8Array(kwBytes.length + 1 + textBytes.length);
    payload.set(kwBytes, 0);
    payload[kwBytes.length] = 0;
    payload.set(textBytes, kwBytes.length + 1);
    const chunk = new Uint8Array(12 + payload.length);
    const cdv = new DataView(chunk.buffer);
    cdv.setUint32(0, payload.length);
    chunk.set(new TextEncoder().encode("tEXt"), 4);
    chunk.set(payload, 8);
    const crcBody = chunk.subarray(4, 8 + payload.length);
    cdv.setUint32(8 + payload.length, crc32(crcBody));
    const out = new Uint8Array(u8.length + chunk.length);
    out.set(u8.subarray(0, iendOffset), 0);
    out.set(chunk, iendOffset);
    out.set(u8.subarray(iendOffset), iendOffset + chunk.length);
    return out;
}

// ── 酒馆角色卡（SillyTavern V1/V2/V3）──────────────────
// 酒馆卡不是特调材料，读进来后按下面的口径映射成一张角色卡材料：
// description → 背景，personality → 性格，scenario → 当前剧情，
// first_mes + alternate_greetings → 开场白，mes_example → 示例对话，
// system_prompt / post_history_instructions / creator_notes → 附加设定。

function asText(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function firstText(...values: unknown[]): string {
    for (const value of values) {
        const text = asText(value).trim();
        if (text) return text;
    }
    return "";
}

function textArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        : [];
}

/** 酒馆卡在 PNG 里是 base64；少数工具会直接写 JSON，两种都认 */
function decodeTavernPayload(text: string): string {
    const trimmed = text.trim();
    try {
        return decodeURIComponent(escape(atob(trimmed.replace(/\s+/g, ""))));
    } catch {
        return trimmed;
    }
}

/** 酒馆卡的 data 段（V2/V3）；V1 裸字段直接返回原对象 */
function tavernCardSource(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const spec = typeof record.spec === "string" ? record.spec : "";
    const data = record.data;
    const dataLooksLikeCard =
        Boolean(data) &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        ("first_mes" in (data as Record<string, unknown>) || "char_name" in (data as Record<string, unknown>));
    const source = (/^chara_card/i.test(spec) || dataLooksLikeCard) && data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : record;
    const name = firstText(source.name, source.char_name);
    if (!name) return null;
    // 只认酒馆卡的特征字段；只有 name/description 的普通 JSON 不当成角色卡
    const tavernFields = [
        "first_mes", "alternate_greetings", "mes_example",
        "char_name", "char_persona", "char_personality", "char_greeting",
        "world_scenario", "example_dialogue",
    ];
    return tavernFields.some((field) => field in source) ? source : null;
}

/** `<START>` + `{{user}}:` / `{{char}}:` 的示例对话 → 特调的 examples */
function parseTavernExamples(text: string): { role: "user" | "char"; text: string }[] {
    if (!text.trim()) return [];
    const out: { role: "user" | "char"; text: string }[] = [];
    let current: { role: "user" | "char"; text: string } | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^<START>$/i.test(line)) {
            current = null;
            continue;
        }
        const match = /^\{\{(user|char)\}\}\s*[:：]\s*([\s\S]*)$/i.exec(line);
        if (match) {
            current = { role: match[1].toLowerCase() === "user" ? "user" : "char", text: match[2] };
            out.push(current);
        } else if (current) {
            current.text += `\n${rawLine}`;
        } else {
            current = { role: "char", text: rawLine };
            out.push(current);
        }
    }
    return out
        .map((entry) => ({ role: entry.role, text: entry.text.trim() }))
        .filter((entry) => entry.text)
        .slice(0, 60);
}

function buildMixCardFromTavern(source: Record<string, unknown>, cover?: string): MixCharacterCard {
    const now = Date.now();
    const charName = firstText(source.name, source.char_name);
    const description = firstText(source.description, source.char_persona);
    const personality = firstText(source.personality, source.char_personality);
    const scenario = firstText(source.scenario, source.world_scenario);
    const firstMes = firstText(source.first_mes, source.greeting, source.char_greeting);
    const alternates = textArray(source.alternate_greetings);
    const mesExample = firstText(source.mes_example, source.example_dialogue);
    const systemPrompt = firstText(source.system_prompt);
    const postHistory = firstText(source.post_history_instructions);
    const creatorNotes = firstText(source.creator_notes);
    const tags = textArray(source.tags);

    const openings = [firstMes, ...alternates].map((text) => text.trim()).filter(Boolean);
    const extra = [
        systemPrompt ? `## 系统提示词\n${systemPrompt}` : "",
        postHistory ? `## 后置指令\n${postHistory}` : "",
        creatorNotes ? `## 作者备注\n${creatorNotes}` : "",
    ].filter(Boolean).join("\n\n");

    return normalizeMixCardProfile({
        kind: "character",
        id: createMixId("mixmat"),
        name: charName,
        charName,
        personality: personality || undefined,
        background: description || undefined,
        plot: scenario || undefined,
        openings,
        examples: parseTavernExamples(mesExample),
        extra: extra || undefined,
        tags: tags.length ? tags : undefined,
        cover,
        createdAt: now,
        updatedAt: now,
    } as MixCharacterCard);
}

/** PNG 字节 → data URL；酒馆卡的那张图就是角色卡封面 */
function bytesToPngDataUrl(u8: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
        binary += String.fromCharCode(...u8.subarray(i, i + chunk));
    }
    return `data:image/png;base64,${btoa(binary)}`;
}

/** 从 PNG 卡解析材料：自有格式优先，其次酒馆卡（chara/ccv3） */
export function parseMixMaterialsFromPng(buffer: ArrayBuffer): MixMaterial[] {
    const u8 = new Uint8Array(buffer);
    if (!isPng(u8)) throw new Error("这不是一个有效的 PNG 文件。");
    const chunks = readPngTextChunks(u8);
    const ours = chunks.get(PNG_KEYWORD);
    if (ours) {
        let json: string;
        try {
            json = decodeURIComponent(escape(atob(ours.trim())));
        } catch {
            throw new Error("这张卡的数据已损坏，请重新导出一张。");
        }
        return parseMixMaterialsFromJson(json);
    }
    for (const keyword of TAVERN_PNG_KEYWORDS) {
        const payload = chunks.get(keyword);
        if (!payload) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(decodeTavernPayload(payload));
        } catch {
            throw new Error("这张酒馆角色卡的数据已损坏，请重新导入。");
        }
        const source = tavernCardSource(parsed);
        if (!source) throw new Error("这张酒馆角色卡缺少角色名，无法导入。");
        return [buildMixCardFromTavern(source, bytesToPngDataUrl(u8))];
    }
    throw new Error("这张 PNG 里没有特调卡或酒馆角色卡数据。");
}

/** 把封面 dataURL 画成 PNG 底图；无封面时画一张纯色占位卡 */
async function buildCardImage(card: MixMaterial): Promise<Uint8Array> {
    const W = 600;
    const H = 880;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境不支持画布。");
    if (card.cover) {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("封面解码失败"));
            el.src = card.cover as string;
        });
        // cover 填满裁切
        const scale = Math.max(W / img.width, H / img.height);
        const dw = img.width * scale;
        const dh = img.height * scale;
        ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    } else {
        const grad = ctx.createLinearGradient(0, 0, W * 0.7, H);
        grad.addColorStop(0, "#2a2438");
        grad.addColorStop(0.55, "#161320");
        grad.addColorStop(1, "#0c0a12");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = "rgba(242, 240, 247, 0.9)";
        ctx.font = "600 44px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(card.name.slice(0, 12), W / 2, H / 2);
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG 编码失败"))), "image/png");
    });
    return new Uint8Array(await blob.arrayBuffer());
}

/**
 * 导出一件材料为自有格式的 PNG 卡（图即是卡）。
 * 落盘统一走 downloadFile：iOS 上是系统分享面板，其余平台是普通下载——
 * 与应用市场、主题包、正则组这些导出保持同一种行为。
 */
export async function exportMixMaterialPng(material: MixMaterial): Promise<void> {
    const payload: MixTransferFile = { mark: FILE_MARK, version: FILE_VERSION, material };
    const base64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    const png = insertPngTextChunk(await buildCardImage(material), PNG_KEYWORD, base64);
    const blob = new Blob([png.buffer as ArrayBuffer], { type: "image/png" });
    await downloadFile(blob, `${safeFileName(material.name)}.png`);
}

/** 导出一件材料为 .json 文件（同上：iOS 走系统分享） */
export async function exportMixMaterial(material: MixMaterial): Promise<void> {
    const payload: MixTransferFile = { mark: FILE_MARK, version: FILE_VERSION, material };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    await downloadFile(blob, `${safeFileName(material.name)}.json`);
}

function isMixKind(value: unknown): value is MixMaterialKind {
    return typeof value === "string" && (MIX_SLOT_ORDER as string[]).includes(value);
}

/**
 * AI 代写的 JSON 有两类高频毛病，直接 JSON.parse 会挂，导入前先救一把：
 * ① 包了 ``` 代码围栏、或前后带了说明文字——掐出首个 { 到最后一个 } 之间的部分；
 * ② 字符串值里混进了真实换行/制表符（JSON 不允许控制字符）——就地转义。
 * 修不动的结构错误（少括号、缺逗号）照旧报"不是有效的 JSON"，不做魔改猜测。
 */
function repairJsonText(text: string): string | null {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    let body = fenced ? fenced[1] : text;
    const objStart = body.indexOf("{");
    const arrStart = body.indexOf("[");
    const start = objStart < 0 ? arrStart : arrStart < 0 ? objStart : Math.min(objStart, arrStart);
    const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
    if (start < 0 || end <= start) return null;
    body = body.slice(start, end + 1);
    let out = "";
    let inStr = false;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (!inStr) {
            if (ch === '"') inStr = true;
            out += ch;
            continue;
        }
        if (ch === "\\") { out += ch + (body[i + 1] ?? ""); i++; continue; }
        if (ch === '"') { inStr = false; out += ch; continue; }
        if (ch === "\n") { out += "\\n"; continue; }
        if (ch === "\r") continue;
        if (ch === "\t") { out += "\\t"; continue; }
        out += ch;
    }
    return out;
}

/**
 * 解析导入的 JSON 文本。
 * 兼容三种写法：本工具导出的带壳文件、裸材料对象、以及一次多件的数组。
 * 导入一律换新 id，避免覆盖酒柜里的同名旧件。
 */
export function parseMixMaterialsFromJson(text: string): MixMaterial[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        const repaired = repairJsonText(text);
        try {
            parsed = JSON.parse(repaired ?? "");
        } catch {
            throw new Error("这不是一个有效的 JSON 文件。");
        }
    }

    const candidates: unknown[] = [];
    const collect = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(collect);
            return;
        }
        if (!value || typeof value !== "object") return;
        const record = value as Record<string, unknown>;
        if (record.mark === FILE_MARK && record.material) {
            collect(record.material);
            return;
        }
        candidates.push(record);
    };
    collect(parsed);

    const now = Date.now();
    const materials: MixMaterial[] = [];
    for (const candidate of candidates) {
        const record = candidate as Record<string, unknown>;
        if (!isMixKind(record.kind)) {
            // 不是特调材料时，再试一次酒馆角色卡（V1 裸字段 / V2 / V3）
            const tavernSource = tavernCardSource(record);
            if (tavernSource) materials.push(buildMixCardFromTavern(tavernSource));
            continue;
        }
        const name = typeof record.name === "string" ? record.name.trim() : "";
        if (!name) continue;
        // 角色卡至少要有一句开场白，否则开不了局
        if (record.kind === "character") {
            const openings = Array.isArray(record.openings)
                ? record.openings.filter((o): o is string => typeof o === "string" && Boolean(o.trim()))
                : [];
            if (openings.length === 0) continue;
            // 文件导入一律视为自己的本地作品：换新 id、剥掉发布关联与导入标记，
            // 修改/导出/发布全部照常（酒材页入柜的"别人的作品"限制与此无关）
            // 资料两种写法只留声明的那种（一框式清分框字段，分框清整段正文），
            // 手写/旧版工具拼出来的文件两边都有时不至于各读各的
            materials.push(normalizeMixCardProfile({
                ...(record as unknown as MixCharacterCard),
                id: createMixId("mixmat"),
                publishedId: undefined,
                publishedAt: undefined,
                imported: undefined,
                name,
                openings,
                createdAt: now,
                updatedAt: now,
            } as MixCharacterCard));
            continue;
        }
        materials.push({
            ...(record as unknown as MixMaterial),
            id: createMixId("mixmat"),
            publishedId: undefined,
            publishedAt: undefined,
            imported: undefined,
            name,
            createdAt: now,
            updatedAt: now,
        } as MixMaterial);
    }

    if (materials.length === 0) {
        // 看得出是酒馆卡、但缺角色名：别让用户对着"认不出来"反复试
        const looksLikeTavernCard = candidates.some((value) => {
            if (!value || typeof value !== "object") return false;
            const record = value as Record<string, unknown>;
            const spec = typeof record.spec === "string" ? record.spec : "";
            if (/^chara_card/i.test(spec)) return true;
            if ("first_mes" in record || "mes_example" in record) return true;
            const data = record.data;
            return Boolean(data && typeof data === "object" && "first_mes" in (data as Record<string, unknown>));
        });
        if (looksLikeTavernCard) {
            throw new Error("这张酒馆角色卡缺少角色名，无法导入。");
        }
        throw new Error("文件里没有能认出来的材料。");
    }
    return materials;
}

// ── 配方文件（整杯打包） ─────────────────────────────
// 材料文件之外的第二种文件：配方本体 + 它引用的全部非官方材料。
// 材料保留原 id——槽位靠 id 引用材料，改 id 就断链；官方出厂件导入端自带，只留引用。

const RECIPE_FILE_MARK = "float-mixology-recipe";

type MixRecipeTransferFile = {
    mark: typeof RECIPE_FILE_MARK;
    version: number;
    recipe: MixRecipe;
    materials: MixMaterial[];
};

/** 导出一杯配方为 .json 文件：配方 + 引用的全部非官方材料打包 */
export async function exportMixRecipeFile(recipe: MixRecipe): Promise<void> {
    const ids = [...new Set(Object.values(recipe.slots).flatMap((entries) => (entries ?? []).map((e) => e.materialId)))];
    const materials = ids
        .map((id) => getMixMaterial(id))
        .filter((m): m is MixMaterial => Boolean(m) && !isMixBuiltinId(m!.id))
        // 云端关联是导出者自己的，不随文件走；imported 由导入端按来源重新打
        .map(({ publishedId: _p, publishedAt: _a, imported: _i, ...rest }) => rest as MixMaterial);
    const { publishedId: _p, publishedAt: _a, imported: _i, ...cleanRecipe } = recipe;
    const payload: MixRecipeTransferFile = { mark: RECIPE_FILE_MARK, version: FILE_VERSION, recipe: cleanRecipe as MixRecipe, materials };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    await downloadFile(blob, `${safeFileName(recipe.name)}.配方.json`);
}

/**
 * 解析配方文件。不是配方文件（材料文件、别的 JSON）返回 null，
 * 让调用方退回材料解析；是配方文件但内容坏了才抛错。
 */
export function parseMixRecipeFile(text: string): { recipe: MixRecipe; materials: MixMaterial[] } | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (record.mark !== RECIPE_FILE_MARK) return null;
    const rawRecipe = record.recipe as Record<string, unknown> | undefined;
    if (!rawRecipe || typeof rawRecipe !== "object") throw new Error("配方文件缺少配方本体。");
    const name = typeof rawRecipe.name === "string" ? rawRecipe.name.trim() : "";
    const slotsRaw = rawRecipe.slots;
    if (!name || !slotsRaw || typeof slotsRaw !== "object") throw new Error("配方文件缺少名称或槽位。");
    // 槽位只收认识的种类与合法条目；条件原样带过（渲染端自会容错）
    const slots: MixRecipe["slots"] = {};
    for (const kind of MIX_SLOT_ORDER) {
        const entries = (slotsRaw as Record<string, unknown>)[kind];
        if (!Array.isArray(entries)) continue;
        const kept: MixSlotEntry[] = entries
            .filter((e): e is { materialId: string; when?: unknown } =>
                Boolean(e) && typeof e === "object" && typeof (e as Record<string, unknown>).materialId === "string")
            .map((e) => ({ materialId: e.materialId, when: e.when } as MixSlotEntry));
        if (kept.length) slots[kind] = kept;
    }
    if (!slots.character?.length) throw new Error("配方文件缺角色卡槽。");
    const materialsRaw = Array.isArray(record.materials) ? record.materials : [];
    const materials: MixMaterial[] = [];
    for (const candidate of materialsRaw) {
        if (!candidate || typeof candidate !== "object") continue;
        const m = candidate as Record<string, unknown>;
        if (!isMixKind(m.kind)) continue;
        if (typeof m.id !== "string" || !m.id.trim()) continue;
        if (typeof m.name !== "string" || !m.name.trim()) continue;
        materials.push(m as unknown as MixMaterial);
    }
    const id = typeof rawRecipe.id === "string" && rawRecipe.id.trim() ? rawRecipe.id : createMixId("mixrec");
    const now = Date.now();
    return {
        recipe: {
            id,
            name,
            slots,
            author: typeof rawRecipe.author === "string" ? rawRecipe.author : undefined,
            createdAt: typeof rawRecipe.createdAt === "number" ? rawRecipe.createdAt : now,
            updatedAt: now,
        },
        materials,
    };
}

/**
 * 把解析出的配方包落库。配方与材料都打 imported——他人作品：
 * 配方可以换用材料（搭配可改），材料内容不可编辑、都不能发布，角色卡正文封存。
 * 材料按 id 落柜（槽位靠 id 引用）：柜里同 id 的自己原件保留沿用，
 * 已导入的同 id 覆盖更新；配方同理，自己的原杯不覆盖。
 * 返回给用户看的结果说明。
 */
/**
 * 一批材料里信任模式机括的名字。信任模式不进沙盒、直接在页面里跑，
 * 每一条入柜路径（文件、大厅、资源市场）落库前都得拿这个名单向用户明示。
 */
export function mixTrustedMechanismNames(materials: MixMaterial[]): string[] {
    return materials
        .filter((m) => m.kind === "mechanism" && m.trusted === true)
        .map((m) => m.name);
}

export function importMixRecipePack(pack: { recipe: MixRecipe; materials: MixMaterial[] }, author?: string): string {
    const signed = author?.trim() || undefined;
    let kept = 0;
    for (const material of pack.materials) {
        const existing = getMixMaterial(material.id);
        if (existing && !existing.imported) {
            kept += 1;
            continue;
        }
        saveMixMaterial({ ...material, imported: true, author: signed || material.author });
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(MIX_CABINET_UPDATED_EVENT));
    const keptNote = kept > 0 ? `（其中 ${kept} 味柜里已有你自己的原件，直接沿用）` : "";
    const prior = loadMixRecipes().find((r) => r.id === pack.recipe.id);
    if (prior && !prior.imported) {
        return `配方「${prior.name}」已是吧台里你自己的原杯，未覆盖；${pack.materials.length} 味材料已处理${keptNote}`;
    }
    saveMixRecipe({
        ...pack.recipe,
        imported: true,
        author: signed || pack.recipe.author,
        createdAt: prior?.createdAt ?? pack.recipe.createdAt,
    });
    return `配方「${pack.recipe.name}」已入吧台，${pack.materials.length} 味材料入柜${keptNote}——导入的作品不能发布，材料内容不可改，搭配可以自己换`;
}
