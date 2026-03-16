import { nanoid } from 'nanoid';

/**
 * 生成 12 位短 ID
 * 使用 nanoid 的自定义字母表（去掉容易混淆的字符如 0, O, l, 1）
 */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

export function generateShortId(size = 12): string {
  return nanoid(size);
}

/**
 * 生成更友好的短 ID（不含容易混淆的字符）
 */
export function generateFriendlyId(size = 12): string {
  let id = '';
  for (let i = 0; i < size; i++) {
    id += ALPHABET.charAt(Math.floor(Math.random() * ALPHABET.length));
  }
  return id;
}
