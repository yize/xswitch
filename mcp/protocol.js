import { StringDecoder } from "node:string_decoder";

/** Chrome 规定 native host 发给扩展的单条消息不超过 1 MB */
export const MAX_TO_EXTENSION_BYTES = 1024 * 1024;
/**
 * 扩展发出的消息（如带全部规则的 get_state 结果）Chrome 允许远大于 1 MB；
 * 这里只设一个防止内存失控的上限，不能按 1 MB 卡，否则规则一多桥接就断。
 */
export const MAX_FROM_EXTENSION_BYTES = 64 * 1024 * 1024;

/**
 * Chrome Native Messaging 帧：4 字节小端长度 + UTF-8 JSON。
 * @param {unknown} value
 * @returns {Buffer}
 */
export function encodeNativeMessage(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_TO_EXTENSION_BYTES) {
    throw new Error("Native Messaging message to the extension exceeds 1 MB");
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class NativeMessageDecoder {
  #buffer = Buffer.alloc(0);

  /**
   * @param {Buffer} chunk
   * @returns {any[]} 已解出的完整消息
   */
  push(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const messages = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32LE(0);
      if (length > MAX_FROM_EXTENSION_BYTES) {
        throw new Error("Native Messaging message exceeds 64 MiB");
      }
      if (this.#buffer.length < length + 4) break;
      const body = this.#buffer.subarray(4, length + 4);
      this.#buffer = this.#buffer.subarray(length + 4);
      messages.push(JSON.parse(body.toString("utf8")));
    }
    return messages;
  }
}

/**
 * 本地 socket 上的消息格式：每行一个 JSON。
 * @param {unknown} value
 * @returns {string}
 */
export function encodeJsonLine(value) {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_FROM_EXTENSION_BYTES) {
    throw new Error("IPC message exceeds 64 MiB");
  }
  return line;
}

export class JsonLineDecoder {
  #buffer = "";
  #decoder = new StringDecoder("utf8");

  /**
   * @param {Buffer | string} chunk
   * @returns {any[]} 已解出的完整消息
   */
  push(chunk) {
    this.#buffer +=
      typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    const messages = [];
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.trim()) messages.push(JSON.parse(line));
      newline = this.#buffer.indexOf("\n");
    }
    // 上限针对单条消息：几条合法消息挤在一起到达时，总长可以超过它
    if (Buffer.byteLength(this.#buffer, "utf8") > MAX_FROM_EXTENSION_BYTES) {
      throw new Error("IPC message exceeds 64 MiB");
    }
    return messages;
  }
}
