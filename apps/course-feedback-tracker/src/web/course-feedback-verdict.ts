/** 授课反馈准入（cloudbase.ts 的 courseFeedbackDenied 用）：查询本身失败（没有 rpc、抛错、带 error）→ 重试提示；成功且是 true → 放行；其余成功结果 → 没权限。 */
export async function courseFeedbackVerdict(query: () => PromiseLike<{ data: unknown; error: unknown }> | undefined): Promise<string | null> {
  let result: { data: unknown; error: unknown } | undefined;
  try {
    result = await query();
  } catch {
    result = undefined;
  }
  if (!result || result.error) return "暂时查不到你的授课反馈权限，请刷新重试。";
  // js-sdk 3.9 的 rdb().rpc() 把 JSON false 变成 {}，所以「不是 true」就算没权限，不能只认 false
  return result.data === true ? null : "这个飞书账号只开通了规划服务评价，没有授课反馈权限。";
}
