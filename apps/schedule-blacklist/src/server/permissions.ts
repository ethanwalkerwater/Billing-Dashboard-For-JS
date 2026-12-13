/** 「排课黑名单」多维表格只该让应用自己读：检查协作者和链接分享，setup 用它决定要不要失败。 */
export interface Member {
  member_type: string;
  member_id: string;
  perm?: string;
}

export interface PublicSettings {
  link_share_entity?: string;
  external_access?: boolean;
}

/** 个人类协作者可以自动移掉；群、部门、用户组等不自动动，列出来让人处理 */
const PERSONAL = new Set(["openid", "userid", "unionid", "email"]);

/** settings 为 undefined 表示读不到分享设置：算「未核实」，不能当作已关闭 */
export function auditPermissions(members: Member[], settings: PublicSettings | undefined, appId: string) {
  const others = members.filter((m) => !(m.member_type === "appid" && m.member_id === appId));
  const removable = others.filter((m) => PERSONAL.has(m.member_type));
  const problems = others.filter((m) => !PERSONAL.has(m.member_type)).map((m) => `协作者 ${m.member_type}:${m.member_id}（${m.perm ?? "?"}）`);
  const link = settings?.link_share_entity;
  if (!link) problems.push("链接分享设置读不到，权限未核实（给排课机器人开 docs:permission.setting:read 后再跑）");
  else if (link !== "closed") problems.push(`链接分享是「${link}」，要改成关闭`);
  if (settings?.external_access) problems.push("允许外部访问，要关掉");
  return { removable, problems };
}
