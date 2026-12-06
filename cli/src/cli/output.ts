/** stdout 只出 JSON：一条命令一个 JSON 值，两空格缩进，末尾换行 */
export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

/** 给人看的提示走 stderr */
export function hint(message: string): void {
  process.stderr.write(message + '\n');
}
