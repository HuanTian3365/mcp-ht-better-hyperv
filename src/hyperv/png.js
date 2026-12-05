/**
 * 最小 PNG 编码器：只做 8 位真彩色（color type 2）、无交错、filter 0 这一种输出。
 *
 * 为什么不引依赖：本 server 只有一处需要写图片，需求就是“把一段 RGB 字节变成合法 PNG”。
 * 为此拉进一个图形库，会让一个 Hyper-V 工具平白多出一串与 Hyper-V 无关的传递依赖。PNG 的
 * 文件结构在这里只用到三个块（IHDR / IDAT / IEND），压缩交给 `node:zlib` 的 deflate，
 * CRC 是三十行的表驱动实现，足够。
 *
 * 输出刻意只支持一种形态：调用方给的就是解码好的 RGB 像素，没有调色板、没有透明通道、
 * 没有隔行扫描。多一种可选形态就多一条没人测过的分支。
 */
import { deflateSync } from 'node:zlib'

/** PNG 文件签名，前 8 字节固定。 */
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 位深：每通道 8 位。 */
const BIT_DEPTH = 8

/** 颜色类型：2 表示真彩色 RGB（每像素 3 字节，无 alpha）。 */
const COLOR_TYPE_RGB = 2

/** CRC32 查表，首次使用时生成。 */
let crcTable = null

/** 生成 CRC32 查找表（多项式 0xEDB88320，即反射后的 0x04C11DB7）。 */
function getCrcTable() {
  if (crcTable) return crcTable
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c
  }
  crcTable = table
  return table
}

/**
 * 计算 PNG 块校验用的 CRC32。
 *
 * @param {Buffer} buffer 块类型 + 块数据
 * @returns {number} 无符号 32 位结果
 */
function crc32(buffer) {
  const table = getCrcTable()
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    c = table[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 拼一个 PNG 块：长度（4）+ 类型（4）+ 数据 + CRC（4）。
 *
 * CRC 覆盖类型和数据，不覆盖长度字段，这是 PNG 规范里最容易写错的一处。
 *
 * @param {string} type 4 个 ASCII 字符的块类型
 * @param {Buffer} data 块数据
 */
function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')

  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)

  return Buffer.concat([head, data, crc])
}

/**
 * 把 RGB 像素编码成 PNG 字节。
 *
 * @param {number} width 图像宽度（像素）
 * @param {number} height 图像高度（像素）
 * @param {Buffer} rgb 长度必须恰好是 `width * height * 3`，逐行从上到下排列
 * @returns {Buffer} 完整的 PNG 文件内容
 */
export function encodePng(width, height, rgb) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`PNG 尺寸非法：${width}x${height}`)
  }
  const stride = width * 3
  if (rgb.length !== stride * height) {
    throw new Error(`PNG 像素数据长度非法：期望 ${stride * height} 字节，实际 ${rgb.length} 字节`)
  }

  // IHDR：宽、高、位深、颜色类型、压缩方法、过滤方法、交错方法。后三个在 PNG 里只有 0 合法。
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.writeUInt8(BIT_DEPTH, 8)
  ihdr.writeUInt8(COLOR_TYPE_RGB, 9)
  ihdr.writeUInt8(0, 10)
  ihdr.writeUInt8(0, 11)
  ihdr.writeUInt8(0, 12)

  // 每行前面加一个 filter 字节。全部用 0（None）：对屏幕截图来说压缩率已经足够，
  // 而实现 Sub/Up/Average/Paeth 只会增加出错面。
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const target = y * (stride + 1)
    raw[target] = 0
    rgb.copy(raw, target + 1, y * stride, (y + 1) * stride)
  }

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * 读回 PNG 里 IHDR 记录的宽高。
 *
 * 只给测试和自检用：解码整张图需要另一套代码，而这里要验证的只是“写出去的宽高对不对”。
 *
 * @param {Buffer} png 完整的 PNG 文件内容
 * @returns {{ width: number, height: number }}
 */
export function readPngSize(png) {
  if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('不是 PNG 文件。')
  }
  if (png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('PNG 的第一个块不是 IHDR。')
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}
