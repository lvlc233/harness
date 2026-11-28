/**
 * `index.ts`（组装）与 `install.ts`（目录安装）之间共享的常量与 profile 名校验。
 *
 * 单独成模块是为了避免两者互相 import：常量与校验放这里，两条线都只向下依赖。
 *
 * @module @new-harness/profile/shared
 */

import { join } from 'node:path'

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
 * profile 的运行时数据根：default 沿用 base home，其它 profile 用自己的目录。
 *
 * `default` 保持历史路径，`<baseHome>/sessions`、`settings.json`、`presets/` 等
 * 位置不变。其它 profile 的数据根就是它的 profile 目录
 * （`<baseHome>/profiles/<name>`），会话、设置、presets 与插件数据都落在那里，
 * 和 `profile.json` 同目录。`baseHome` 是 `profiles/` 的容器，不随 profile 变。
 *
 * 这里只拼路径，不创建目录；目录由真正写数据的调用方按需创建。
 *
 * @param baseHome - base home，`profiles/` 所在目录。
 * @param name - profile 名；缺省 `default`。
 * @returns 该 profile 的数据根。
 */
export function profileDataHome(baseHome: string, name: string = DEFAULT_PROFILE_NAME): string {
  assertProfileName(name)
  return name === DEFAULT_PROFILE_NAME ? baseHome : join(baseHome, 'profiles', name)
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
