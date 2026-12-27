/** 浏览器演示里顶替 node:crypto，只用到随机数 */
export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
