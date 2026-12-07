import type { Character, CanvasBgItem } from "./character-types";
import type { WorldBookEntry } from "./settings-types";
import { normalizeTimeZone } from "./character-time";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const STORAGE_KEY = "ai_phone_characters_v1";
const BG_ITEMS_STORAGE_KEY = "ai_phone_bg_items_v1";
export const CHARACTERS_UPDATED_EVENT = "characters-updated";
registerKvMigration(STORAGE_KEY);
registerKvMigration(BG_ITEMS_STORAGE_KEY);

// ── Read Cache (invalidated on writes) ──────────
let _charsCache: Character[] | null = null;

// ── localStorage CRUD ────────────────────────────────

export function generateWechatID(): string {
  const prefixes = ["138", "139", "150", "151", "158", "159", "170", "176", "186", "188", "199"];
  const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
  const suffix = Math.floor(Math.random() * 100000000).toString().padStart(8, '0');
  return prefix + suffix;
}

export function loadCharacters(): Character[] {
  if (_charsCache) return _charsCache;
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];

    let needsSave = false;
    const chars = parsed.filter(isValidCharacter).map((raw: Character) => {
      const char = { ...raw } as Character & { alternate_greetings?: unknown };
      // 老数据里酒馆字段是下划线写法，读的时候并到 camelCase 上，别丢开场白。
      if ("alternate_greetings" in char) {
        if (!char.alternateGreetings && Array.isArray(char.alternate_greetings)) {
          char.alternateGreetings = char.alternate_greetings.filter(
            (item): item is string => typeof item === "string" && Boolean(item.trim()),
          );
        }
        delete char.alternate_greetings;
        needsSave = true;
      }
      if (typeof char.greeting !== "string" || !char.greeting.trim()) {
        if ("greeting" in char) {
          delete char.greeting;
          needsSave = true;
        }
      }
      if (char.alternateGreetings && !char.alternateGreetings.length) {
        delete char.alternateGreetings;
        needsSave = true;
      }
      if (!char.wechatID) {
        char.wechatID = generateWechatID();
        needsSave = true;
      }
      const normalizedTimeZone = normalizeTimeZone(char.timeZone);
      if (char.timeZone !== normalizedTimeZone) {
        if (normalizedTimeZone) char.timeZone = normalizedTimeZone;
        else delete char.timeZone;
        needsSave = true;
      }
      // Sanitize avatars: only keep data-URLs and http(s) URLs
      if (char.avatar && !char.avatar.startsWith("data:") && !char.avatar.startsWith("http://") && !char.avatar.startsWith("https://")) {
        char.avatar = null;
        needsSave = true;
      }
      return char as Character;
    });

    if (needsSave) {
      setTimeout(() => saveCharacters(chars), 0);
    }
    _charsCache = chars;
    return chars;
  } catch {
    return [];
  }
}

export function saveCharacters(chars: Character[]): void {
  if (typeof window === "undefined") return;
  kvSet(STORAGE_KEY, JSON.stringify(chars));
  _charsCache = null;
  window.dispatchEvent(new CustomEvent(CHARACTERS_UPDATED_EVENT));
}

export function loadBackgroundItems(): CanvasBgItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(BG_ITEMS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidBgItem);
  } catch {
    return [];
  }
}

export function saveBackgroundItems(items: CanvasBgItem[]): void {
  if (typeof window === "undefined") return;
  kvSet(BG_ITEMS_STORAGE_KEY, JSON.stringify(items));
}

/**
 * 画布装饰物（档案/便签/碎片那些纸片）只在第一次铺一次。
 * 以前是「画布空了就自动补满」，用户把纸片全删掉后，下次进来又被补一批，删不干净。
 * 用这个标记记住「已经自动铺过 / 用户自己整理过」，之后清空就保持清空。
 */
const BG_ITEMS_SEEDED_KEY = "ai_phone_bg_items_seeded_v1";

export function hasSeededBackgroundItems(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return kvGet(BG_ITEMS_SEEDED_KEY) === "1";
  } catch {
    return true;
  }
}

export function markBackgroundItemsSeeded(): void {
  if (typeof window === "undefined") return;
  try {
    kvSet(BG_ITEMS_SEEDED_KEY, "1");
  } catch {
    // 存储不可用时宁可下次再铺一次，也不要影响画布本身
  }
}

function isValidBgItem(x: unknown): x is CanvasBgItem {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as CanvasBgItem).id === "string" &&
    typeof (x as CanvasBgItem).type === "string" &&
    typeof (x as CanvasBgItem).x === "number" &&
    typeof (x as CanvasBgItem).y === "number"
  );
}

function isValidCharacter(x: unknown): x is Character {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as Character).id === "string" &&
    typeof (x as Character).name === "string"
  );
}

export function createCharacter(
  data: Omit<Character, "id" | "createdAt" | "updatedAt" | "wechatID"> & { wechatID?: string }
): Character {
  const now = new Date().toISOString();
  return {
    ...data,
    id: `char_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    wechatID: data.wechatID || generateWechatID(),
    tags: data.tags || [],
    createdAt: now,
    updatedAt: now,
  };
}

// ── JSON import/export ───────────────────────────────

export function exportCharacterAsJson(char: Character): void {
  const payload = {
    schema: "ai_phone_character",
    schema_version: "1.0",
    name: char.name,
    description: char.persona,
    personality: char.personality || "",
    greeting: char.greeting || "",
    alternateGreetings: char.alternateGreetings || [],
    avatar: char.avatar ?? "none",
    tags: char.tags || [],
    wechatID: char.wechatID || "",
    timeZone: char.timeZone || "",
    polaroidStyle: char.polaroidStyle ?? 0,
    polaroidSize: char.polaroidSize || "random",
    polaroidImageX: char.polaroidImageX ?? 50,
    polaroidImageY: char.polaroidImageY ?? 50,
    polaroidImageZoom: char.polaroidImageZoom ?? 1,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  triggerDownload(blob, `${sanitizeFilename(char.name)}.json`);
}

export type CharacterImportData = Omit<
  Character,
  "id" | "createdAt" | "updatedAt"
>;

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const text = textValue(value).trim();
    if (text) return text;
  }
  return "";
}

function textList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

/** 酒馆卡（SillyTavern V1/V2/V3）的 data 段；不是酒馆卡返回 null */
function tavernSourceOf(obj: Record<string, unknown>): Record<string, unknown> | null {
  const spec = typeof obj.spec === "string" ? obj.spec : "";
  const data = obj.data;
  const dataLooksLikeCard =
    Boolean(data) &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    ("first_mes" in (data as Record<string, unknown>) || "char_name" in (data as Record<string, unknown>));
  const src = (/^chara_card/i.test(spec) || dataLooksLikeCard) && data && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : obj;
  if (!firstText(src.name, src.char_name)) return null;
  const tavernFields = [
    "first_mes", "alternate_greetings", "mes_example",
    "char_name", "char_persona", "char_personality", "char_greeting",
    "world_scenario", "example_dialogue",
  ];
  return tavernFields.some((field) => field in src) ? src : null;
}

/** 有些卡把 first_mes 写成版权/声明，真正的开场白放在 alternate_greetings 里 */
function looksLikeOpeningNotice(text: string): boolean {
  const value = text.trim();
  if (!value || value.length > 120) return false;
  return /禁止商用|禁止二传|禁止转载|禁止盗卖|禁止二改|二传|二改|版权|copyright|禁转/i.test(value);
}

/** 酒馆卡 → 手机角色：scenario / mes_example 并进 persona，开场白单独留 */
function characterFromTavernSource(src: Record<string, unknown>): CharacterImportData {
  const description = firstText(src.description, src.char_persona);
  const scenario = firstText(src.scenario, src.world_scenario);
  const mesExample = firstText(src.mes_example, src.example_dialogue);
  const persona = [
    description,
    scenario ? `## 场景\n${scenario}` : "",
    mesExample ? `## 示例对话\n${mesExample}` : "",
  ].filter(Boolean).join("\n\n");
  const alternateGreetings = textList(src.alternate_greetings);
  let greeting = firstText(src.first_mes, src.greeting, src.char_greeting);
  if (greeting && looksLikeOpeningNotice(greeting) && alternateGreetings.length > 0) {
    // 主开场白只是声明：默认改用第一条真开场白，声明保留在列表最后，避免丢内容。
    const notice = greeting;
    greeting = alternateGreetings.shift() || "";
    alternateGreetings.push(notice);
  } else if (!greeting && alternateGreetings.length > 0) {
    // 没有 first_mes 时用第一条备用开场白，保证加好友后 TA 有话说。
    greeting = alternateGreetings.shift() || "";
  }

  return {
    name: firstText(src.name, src.char_name) || "未命名角色",
    persona,
    avatar: validAvatar(src.avatar),
    personality: firstText(src.personality, src.char_personality) || undefined,
    greeting: greeting || undefined,
    alternateGreetings,
    tags: textList(src.tags),
    wechatID: firstText(src.wechatID) || undefined,
    timeZone: normalizeTimeZone(src.timeZone ?? src.timezone ?? src.time_zone),
  };
}

// Helper: validate avatar — only accept data-URLs and http(s) URLs
function validAvatar(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.trim();
  if (s === "none") return null;
  if (s.startsWith("data:") || s.startsWith("http://") || s.startsWith("https://")) return s;
  return null;
}

// ── 酒馆世界书（character_book）──────────────────────

export type TavernWorldBookData = {
  name: string;
  entries: WorldBookEntry[];
};

function tavernWorldBookEntry(raw: unknown, index: number): WorldBookEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const ext = e.extensions && typeof e.extensions === "object" && !Array.isArray(e.extensions)
    ? e.extensions as Record<string, unknown>
    : {};
  const keyList = Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : [];
  const key = keyList.length > 0
    ? keyList.map((item) => String(item)).filter(Boolean).join(",")
    : String(e.key ?? e.keys ?? e.keyword ?? "");
  // 酒馆的 extensions.position 是更精确的位置（4 = 按 depth 插入聊天历史）；
  // 旧字段 position 常常只是 before_char/after_char，不能覆盖它。
  const rawPosition = ext.position !== undefined ? ext.position : e.position;
  let position: WorldBookEntry["position"] = "before_char";
  if (typeof rawPosition === "string") {
    position = /^\d+$/.test(rawPosition)
      ? Number(rawPosition)
      : rawPosition as WorldBookEntry["position"];
  } else if (typeof rawPosition === "number") {
    position = rawPosition;
  }
  // 关键：enabled:false 也要保留，只是标记为禁用；不能因为关着就丢掉。
  const enabled = e.enabled !== false && e.disable !== true && e.disabled !== true;
  return {
    uid: e.uid != null
      ? String(e.uid)
      : e.id != null
        ? String(e.id)
        : `tavern-wb-${index}-${Math.random().toString(36).slice(2, 8)}`,
    key,
    content: String(e.content ?? ""),
    comment: String(e.comment ?? e.name ?? ""),
    use_regex: Boolean(e.use_regex ?? ext.use_regex ?? false),
    disable: !enabled,
    constant: Boolean(e.constant ?? false),
    position,
    depth: Number(e.depth ?? ext.depth) || 0,
    probability: Number(e.probability ?? ext.probability) || 100,
    useProbability: Boolean(e.useProbability ?? ext.useProbability ?? false),
    role: Number(e.role ?? ext.role) || 0,
    insertion_order: Number(e.insertion_order ?? e.order ?? ext.order ?? 50),
  };
}

function tavernWorldBookOf(src: Record<string, unknown>): TavernWorldBookData | null {
  const rawBook = src.character_book;
  if (!rawBook || typeof rawBook !== "object" || Array.isArray(rawBook)) return null;
  const book = rawBook as Record<string, unknown>;
  const rawEntries = book.entries;
  const list = Array.isArray(rawEntries)
    ? rawEntries
    : rawEntries && typeof rawEntries === "object"
      ? Object.values(rawEntries as Record<string, unknown>)
      : [];
  const entries = list
    .map((raw, index) => tavernWorldBookEntry(raw, index))
    .filter((entry): entry is WorldBookEntry => Boolean(entry));
  if (entries.length === 0) return null;
  return {
    name: firstText(book.name),
    entries,
  };
}

export function parseTavernWorldBookFromJson(text: string): TavernWorldBookData | null {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const src = tavernSourceOf(obj);
    return src ? tavernWorldBookOf(src) : null;
  } catch {
    return null;
  }
}

function characterFromJsonObject(obj: Record<string, unknown>): CharacterImportData | null {
  // 酒馆卡（含开场白）优先按酒馆格式读；自有格式与旧版裸 JSON 走原逻辑。
  const tavernSource = tavernSourceOf(obj);
  if (tavernSource) return characterFromTavernSource(tavernSource);

  const src = (obj.schema === "ai_phone_character" && typeof obj.data === "object" && obj.data !== null)
    ? obj.data as Record<string, unknown>
    : obj;

  const polaroidStyle = typeof src.polaroidStyle === "number" && Number.isFinite(src.polaroidStyle)
    ? Math.max(0, Math.min(4, Math.round(src.polaroidStyle)))
    : undefined;
  const polaroidSize = src.polaroidSize === "small" || src.polaroidSize === "medium" || src.polaroidSize === "large"
    ? src.polaroidSize
    : "random" as const;
  const polaroidImageX = typeof src.polaroidImageX === "number" && Number.isFinite(src.polaroidImageX)
    ? Math.max(0, Math.min(100, src.polaroidImageX))
    : undefined;
  const polaroidImageY = typeof src.polaroidImageY === "number" && Number.isFinite(src.polaroidImageY)
    ? Math.max(0, Math.min(100, src.polaroidImageY))
    : undefined;
  const polaroidImageZoom = typeof src.polaroidImageZoom === "number" && Number.isFinite(src.polaroidImageZoom)
    ? Math.max(1, Math.min(3, src.polaroidImageZoom))
    : undefined;

  return {
    name: String(src.name ?? ""),
    persona: String(src.description ?? src.persona ?? ""),
    avatar: validAvatar(src.avatar),
    personality: typeof src.personality === "string" && src.personality.trim() ? src.personality : undefined,
    greeting: firstText(src.greeting, src.first_mes) || undefined,
    alternateGreetings: textList(src.alternateGreetings ?? src.alternate_greetings),
    tags: Array.isArray(src.tags) ? src.tags.map(String) : [],
    wechatID: typeof src.wechatID === "string" && src.wechatID.trim() ? src.wechatID : undefined,
    timeZone: normalizeTimeZone(src.timeZone ?? src.timezone ?? src.time_zone),
    polaroidStyle,
    polaroidSize,
    polaroidImageX,
    polaroidImageY,
    polaroidImageZoom,
  };
}

export function parseCharacterFromJson(
  text: string
): CharacterImportData | null {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    return characterFromJsonObject(obj);
  } catch {
    return null;
  }
}

// ── PNG import/export ────────────────────────────────

function readPngTextChunk(u8: Uint8Array, keyword: string): string | null {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (u8[i] !== sig[i]) return null;
  }

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = 8;

  while (offset + 12 <= u8.length) {
    const length = dv.getUint32(offset);
    const type = String.fromCharCode(
      u8[offset + 4],
      u8[offset + 5],
      u8[offset + 6],
      u8[offset + 7]
    );

    if (type === "tEXt") {
      const data = u8.subarray(offset + 8, offset + 8 + length);
      let sep = -1;
      for (let i = 0; i < data.length; i++) {
        if (data[i] === 0) {
          sep = i;
          break;
        }
      }
      if (sep >= 0) {
        const kw = new TextDecoder().decode(data.subarray(0, sep));
        if (kw.toLowerCase() === keyword.toLowerCase()) {
          // 多数酒馆卡存的是 base64（纯 ASCII）；也有直接存 UTF-8 JSON 的，统一按 UTF-8 读，
          // 避免大卡/非 ASCII 内容被 latin1 读成乱码。
          return new TextDecoder().decode(data.subarray(sep + 1));
        }
      }
    } else if (type === "iTXt") {
      const data = u8.subarray(offset + 8, offset + 8 + length);
      let pos = 0;
      while (pos < data.length && data[pos] !== 0) pos++;
      const kw = new TextDecoder().decode(data.subarray(0, pos));
      if (kw.toLowerCase() === keyword.toLowerCase()) {
        pos++; // skip null
        const compressionFlag = data[pos++];
        pos++; // compression method
        while (pos < data.length && data[pos] !== 0) pos++;
        pos++; // lang tag null
        while (pos < data.length && data[pos] !== 0) pos++;
        pos++; // translated keyword null
        if (compressionFlag === 0) {
          return new TextDecoder().decode(data.subarray(pos));
        }
      }
    }

    offset += 12 + length;
  }

  return null;
}

function decodePngPayload(payload: string): string {
  try {
    // 酒馆卡标准存法：base64(UTF-8 JSON)
    return decodeURIComponent(escape(atob(payload.trim().replace(/\s+/g, ""))));
  } catch {
    // 少数卡直接存 JSON 文本
    return payload;
  }
}

function readPngPayloadObject(buffer: ArrayBuffer): Record<string, unknown> | null {
  const u8 = new Uint8Array(buffer);
  // 自有格式优先；其次酒馆卡（ccv3 比 chara 新，先试）。
  const payload = readPngTextChunk(u8, "ai_phone_character")
    ?? readPngTextChunk(u8, "ccv3")
    ?? readPngTextChunk(u8, "chara");
  if (!payload) return null;

  try {
    const obj = JSON.parse(decodePngPayload(payload));
    return obj && typeof obj === "object" && !Array.isArray(obj)
      ? obj as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function parseCharacterFromPng(
  buffer: ArrayBuffer
): CharacterImportData | null {
  const obj = readPngPayloadObject(buffer);
  return obj ? characterFromJsonObject(obj) : null;
}

export function parseTavernWorldBookFromPng(buffer: ArrayBuffer): TavernWorldBookData | null {
  const obj = readPngPayloadObject(buffer);
  if (!obj) return null;
  const src = tavernSourceOf(obj);
  return src ? tavernWorldBookOf(src) : null;
}

// ── CRC32 ────────────────────────────────────────────

let _crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (_crcTable) return _crcTable;
  _crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    _crcTable[n] = c;
  }
  return _crcTable;
}

function crc32(buf: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngTextChunk(keyword: string, text: string): Uint8Array {
  const kwBytes = new TextEncoder().encode(keyword);
  // base64 是纯 ASCII，用 latin1 存储
  const textBytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) textBytes[i] = text.charCodeAt(i);
  const dataLen = kwBytes.length + 1 + textBytes.length;
  const typeBytes = new TextEncoder().encode("tEXt");

  const crcInput = new Uint8Array(4 + dataLen);
  crcInput.set(typeBytes, 0);
  crcInput.set(kwBytes, 4);
  crcInput[4 + kwBytes.length] = 0;
  crcInput.set(textBytes, 4 + kwBytes.length + 1);
  const crcVal = crc32(crcInput);

  const chunk = new Uint8Array(4 + 4 + dataLen + 4);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, dataLen);
  chunk.set(typeBytes, 4);
  chunk.set(kwBytes, 8);
  chunk[8 + kwBytes.length] = 0;
  chunk.set(textBytes, 8 + kwBytes.length + 1);
  dv.setUint32(4 + 4 + dataLen, crcVal);
  return chunk;
}

function injectPngTextChunk(pngBytes: Uint8Array, chunk: Uint8Array): Uint8Array {
  // 在 IHDR 之后插入（偏移量 = 8签名 + 4长度 + 4类型 + 13数据 + 4CRC = 33）
  const insertAt = 33;
  const result = new Uint8Array(pngBytes.length + chunk.length);
  result.set(pngBytes.subarray(0, insertAt), 0);
  result.set(chunk, insertAt);
  result.set(pngBytes.subarray(insertAt), insertAt + chunk.length);
  return result;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("canvas.toBlob failed"));
        return;
      }
      blob.arrayBuffer().then((ab) => resolve(new Uint8Array(ab)), reject);
    }, "image/png");
  });
}

function drawInitialsAvatar(ctx: CanvasRenderingContext2D, name: string): void {
  ctx.fillStyle = "#7a6080";
  ctx.fillRect(0, 0, 400, 400);
  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.beginPath();
  ctx.arc(200, 200, 185, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = "bold 160px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText((name ?? "").charAt(0) || "?", 200, 210);
}

async function avatarToPngBytes(avatar: string | null, name: string): Promise<Uint8Array> {
  if (avatar) {
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("No ctx"));
            return;
          }
          ctx.drawImage(img, 0, 0);
          canvasToPngBytes(canvas).then(resolve).catch(reject);
        };
        img.onerror = reject;
        img.src = avatar;
      });
    } catch {
      // Fallback below
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 400;
  const ctx = canvas.getContext("2d")!;
  drawInitialsAvatar(ctx, name);
  return canvasToPngBytes(canvas);
}

export async function exportCharacterAsPng(char: Character): Promise<void> {
  const payload = {
    schema: "ai_phone_character",
    schema_version: "1.0",
    name: char.name,
    description: char.persona,
    personality: char.personality || "",
    greeting: char.greeting || "",
    alternateGreetings: char.alternateGreetings || [],
    avatar: "none",
    tags: char.tags || [],
    wechatID: char.wechatID || "",
    timeZone: char.timeZone || "",
  };
  const jsonStr = JSON.stringify(payload);
  const base64 = btoa(unescape(encodeURIComponent(jsonStr)));

  const pngBytes = await avatarToPngBytes(char.avatar, char.name);
  const textChunk = buildPngTextChunk("ai_phone_character", base64);
  const finalBytes = injectPngTextChunk(pngBytes, textChunk);

  const blob = new Blob([finalBytes.buffer as ArrayBuffer], { type: "image/png" });
  triggerDownload(blob, `${sanitizeFilename(char.name)}.png`);
}

// ── 工具函数 ─────────────────────────────────────────

function sanitizeFilename(name: string): string {
  return (name || "角色").replace(/[/\\:*?"<>|]/g, "_").slice(0, 60);
}

async function triggerDownload(blob: Blob, filename: string): Promise<void> {
  const { downloadFile } = await import("./download-utils");
  await downloadFile(blob, filename);
}
