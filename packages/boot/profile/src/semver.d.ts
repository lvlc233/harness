/**
 * `semver` v6 没有自带类型声明；这里只声明本包用到的部分。
 *
 * 只声明 default 导出：运行期 `import semver from 'semver'` 从 CJS 拿到的就是
 * 整个 `semver` 对象，不用 `esModuleInterop`。
 */
declare module 'semver' {
  const semver: {
    /**
     * 判断版本是否落在 range 内。
     * @param version - 待检查的版本。
     * @param range - semver range。
     * @param loose - 是否宽松解析。
     * @returns 满足时为 true；版本或 range 非法时为 false。
     */
    satisfies(version: string, range: string, loose?: boolean): boolean
    /**
     * 把 range 规范化。
     * @param range - semver range。
     * @param loose - 是否宽松解析。
     * @returns 规范化后的 range；非法时为 null。
     */
    validRange(range: string, loose?: boolean): string | null
  }
  export default semver
}
