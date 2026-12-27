/** 演示（浏览器、小程序）里顶替 node:crypto，只用来编演示的邀请码，不能用在线上 */
export const randomBytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
