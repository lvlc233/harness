/**
 * 从图片字节头部读出像素宽高。
 *
 * 只读文件头，不解码图像：PNG 的 IHDR、GIF 的逻辑屏幕、WebP 的 VP8X/VP8/VP8L
 * 与 JPEG 的第一个 SOFn 段。尺寸用于视觉 token 估算（见
 * `estimateImageTokens()`），所以这里只关心宽高，不校验 CRC 或图像内容。
 *
 * 任何不认识、截断或字段非正的头都返回 undefined：调用方按「没有尺寸」处理，
 * 不因此拒绝图片。
 *
 * @module @new-harness/attachment/image-size
 */

/** 一张图片的像素尺寸。 */
export interface ImageDimensions {
  /** 宽，正整数像素。 */
  readonly width: number
  /** 高，正整数像素。 */
  readonly height: number
}

/** PNG 文件头：8 字节签名。 */
const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** JPEG 里带图像尺寸的 SOF 标记；C4（DHT）、C8（JPG）、CC（DAC）不是 SOF。 */
const JPEG_SOF_MARKERS = Object.freeze([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

/**
 * 校验宽高都是正安全整数。
 * @param width - 候选宽。
 * @param height - 候选高。
 * @returns 合法时返回冻结的尺寸对象，否则 undefined。
 */
function dimensionsOf(width: number, height: number): ImageDimensions | undefined {
  if (!Number.isSafeInteger(width) || width <= 0) return undefined
  if (!Number.isSafeInteger(height) || height <= 0) return undefined
  return Object.freeze({ width, height })
}

/**
 * 判断字节是否以给定签名开头。
 * @param bytes - 图片字节。
 * @param signature - 期望的签名。
 * @returns 前缀一致时为 true。
 */
function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false
  return signature.every((value, index) => bytes[index] === value)
}

/**
 * 读大端 16 位无符号整数。
 * @param bytes - 图片字节。
 * @param offset - 起点；越界时读到 undefined。
 * @returns 数值；越界时 undefined。
 */
function readUInt16BE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 2 > bytes.byteLength) return undefined
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number)
}

/**
 * 读小端 24 位无符号整数。
 * @param bytes - 图片字节。
 * @param offset - 起点；越界时读到 undefined。
 * @returns 数值；越界时 undefined。
 */
function readUInt24LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 3 > bytes.byteLength) return undefined
  return (bytes[offset] as number)
    | ((bytes[offset + 1] as number) << 8)
    | ((bytes[offset + 2] as number) << 16)
}

/**
 * 读大端 32 位无符号整数。
 * @param bytes - 图片字节。
 * @param offset - 起点；越界时读到 undefined。
 * @returns 数值；越界时 undefined。
 */
function readUInt32BE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 4 > bytes.byteLength) return undefined
  return ((bytes[offset] as number) << 24 >>> 0)
    + ((bytes[offset + 1] as number) << 16)
    + ((bytes[offset + 2] as number) << 8)
    + (bytes[offset + 3] as number)
}

/**
 * 读小端 16 位无符号整数。
 * @param bytes - 图片字节。
 * @param offset - 起点；越界时读到 undefined。
 * @returns 数值；越界时 undefined。
 */
function readUInt16LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 2 > bytes.byteLength) return undefined
  return ((bytes[offset + 1] as number) << 8) | (bytes[offset] as number)
}

/**
 * 读一个小端 32 位无符号整数。
 * @param bytes - 图片字节。
 * @param offset - 起点；越界时读到 undefined。
 * @returns 数值；越界时 undefined。
 */
function readUInt32LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 4 > bytes.byteLength) return undefined
  return ((bytes[offset] as number)
    + ((bytes[offset + 1] as number) << 8)
    + ((bytes[offset + 2] as number) << 16)
    + ((bytes[offset + 3] as number) << 24)) >>> 0
}

/**
 * 读 PNG 尺寸：IHDR 是签名之后的第一个块，宽高是其中的第 1、2 个 32 位字段。
 * @param bytes - 图片字节。
 * @returns 尺寸；不是 PNG 或 IHDR 缺失时 undefined。
 */
function pngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (!startsWith(bytes, PNG_SIGNATURE)) return undefined
  // 偏移 8..12 是 IHDR 的块长度，12..16 是块类型，16..24 是宽高。
  if (bytes.byteLength >= 24
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
    const width = readUInt32BE(bytes, 16)
    const height = readUInt32BE(bytes, 20)
    if (width !== undefined && height !== undefined) return dimensionsOf(width, height)
  }
  return undefined
}

/**
 * 读 GIF 尺寸：逻辑屏幕宽高是签名之后的两个小端 16 位字段。
 * @param bytes - 图片字节。
 * @returns 尺寸；不是 GIF 时 undefined。
 */
function gifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (!startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return undefined
  const width = readUInt16LE(bytes, 6)
  const height = readUInt16LE(bytes, 8)
  return width === undefined || height === undefined ? undefined : dimensionsOf(width, height)
}

/**
 * 读 JPEG 尺寸：顺序扫段，取第一个 SOFn 里的高与宽。
 *
 * 段长度包含长度字段自身；RST/EOI 等无长度段按 2 字节推进。
 * @param bytes - 图片字节。
 * @returns 尺寸；没有 SOF 段或结构异常时 undefined。
 */
function jpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return undefined
    // 填充字节 0xFF 可以连续出现；跳过它们再读标记。
    let marker = bytes[offset + 1] as number
    while (marker === 0xff && offset + 2 < bytes.byteLength) {
      offset += 1
      marker = bytes[offset + 1] as number
    }
    offset += 2
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    const length = readUInt16BE(bytes, offset)
    if (length === undefined || length < 2) return undefined
    if (JPEG_SOF_MARKERS.includes(marker)) {
      // SOFn：精度(1) 高(2) 宽(2) 分量数(1)...
      const height = readUInt16BE(bytes, offset + 3)
      const width = readUInt16BE(bytes, offset + 5)
      return width === undefined || height === undefined ? undefined : dimensionsOf(width, height)
    }
    offset += length
  }
  return undefined
}

/**
 * 读 WebP 尺寸：按容器里的第一个图像块区分 VP8X / VP8 / VP8L。
 *
 * VP8X 的宽高是「实际值 - 1」的 24 位小端字段；VP8 的宽高在两个 16 位字段的
 * 低 14 位；VP8L 把宽高压缩进 4 个字节的比特位。
 * @param bytes - 图片字节。
 * @returns 尺寸；不是 WebP 或块不认识时 undefined。
 */
function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.byteLength < 16) return undefined
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return undefined
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return undefined
  const fourcc = String.fromCharCode(bytes[12] as number, bytes[13] as number, bytes[14] as number, bytes[15] as number)
  if (fourcc === 'VP8X') {
    // 块负载：1 字节 flags + 3 字节保留，然后是 3 字节宽-1 与 3 字节高-1。
    const width = readUInt24LE(bytes, 24)
    const height = readUInt24LE(bytes, 27)
    return width === undefined || height === undefined ? undefined : dimensionsOf(width + 1, height + 1)
  }
  if (fourcc === 'VP8 ') {
    // 帧标签(3) + 起始码 0x9d 0x01 0x2a(3)，随后是 16 位宽、16 位高。
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
    const width = readUInt16LE(bytes, 26)
    const height = readUInt16LE(bytes, 28)
    if (width === undefined || height === undefined) return undefined
    return dimensionsOf(width & 0x3fff, height & 0x3fff)
  }
  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) return undefined
    if (bytes.byteLength < 25) return undefined
    const bits = readUInt32LE(bytes, 21)
    if (bits === undefined) return undefined
    const width = (bits & 0x3fff) + 1
    const height = ((bits >>> 14) & 0x3fff) + 1
    return dimensionsOf(width, height)
  }
  return undefined
}

/**
 * 从图片字节头部解析像素宽高。
 *
 * 只接受本包支持的四种 MIME（PNG/JPEG/WebP/GIF），靠文件签名判断，不信任调用
 * 方声明的媒体类型。解析不出尺寸（格式不认识、头被截断、字段非正）时返回
 * undefined，由调用方决定是否退化成「没有尺寸」。
 * @param bytes - 解码后的图片字节。
 * @returns 像素宽高；解析失败时为 undefined。
 */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  return pngDimensions(bytes)
    ?? gifDimensions(bytes)
    ?? jpegDimensions(bytes)
    ?? webpDimensions(bytes)
}
