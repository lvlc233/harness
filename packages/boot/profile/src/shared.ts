/**
 * `index.ts`（组装）与 `install.ts`（目录安装）之间共享的常量与 profile 名校验。
 *
 * 单独成模块是为了避免两者互相 import：常量与校验放这里，两条线都只向下依赖。
 *
 * @module @new-harness/profile/shared
 */

/** 缺少 `--profile` 时使用的隐式 profile 名。 */
export const DEFAULT_PROFILE_NAME = 'default'

/**
 * 没有写 `bundles` 时的默认组装顺序。
 *
 * 等价于切片 1 里 `createHarness` 硬编码的 core → tools → host。
 */
export const DEFAULT_BUNDLE_NAMES: readonly string[] = Object.freeze([
  '@new-harness/bundle-core',
  '@new-harness/bundle-tools',
  '@new-harness/bundle-host',
])

/**
 * 校验 profile 名：只允许路径分隔符以外的安全字符。
 *
 * profile 名会拼进 `<home>/profiles/<name>/` 并用于 `npm install` 的工作目录，
 * 所以 `..`、分隔符与空串必须当场拒绝。
 *
 * @param name - profile 名。
 * @returns 合法时为 true。
 */
export function isProfileName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
}

/**
 * 断言 profile 名合法。
 * @param name - profile 名。
 * @throws profile 名含路径分隔符或其他不安全字符时。
 */
export function assertProfileName(name: string): void {
  if (!isProfileName(name)) {
    throw new Error(`invalid profile name "${name}"; expected letters, digits, ".", "_" or "-"`)
  }
}

/**
 * 去掉文本开头的 UTF-8 BOM。
 *
 * Windows 编辑器与 PowerShell 的 `Set-Content -Encoding utf8` 都会写 BOM，而
 * `JSON.parse` 不认它；npm 自己容忍带 BOM 的 package.json，我们读同一批文件时
 * 也要容忍，否则报错会变成“JSON 非法”这种误导人的话。
 *
 * @param text - 读到的文本。
 * @returns 去掉 BOM 的文本。
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}
