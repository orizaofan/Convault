/** Only an unambiguous rule can become an automatic action. Never infer scope or permissions. */
export function archiveRule(text: string) {
  const input = text.trim();
  const zh = input.replace(/\s+/g, "").match(
    /^(每天|每日|每周)(?:自动)?(?:归档(?:超过)?([1-9]\d{0,3})天(?:没有新消息|无新消息|未活跃|不活跃)的?会话|(?:把|将)(?:超过)?([1-9]\d{0,3})天(?:没有新消息|无新消息|未活跃|不活跃)的?会话归档)[。！]?$/,
  );
  const en = input.match(/^(daily|weekly),?\s+archive conversations inactive for ([1-9]\d{0,3}) days\.?$/i);
  const days = Number(zh?.[2] ?? zh?.[3] ?? en?.[2]);
  if (!Number.isInteger(days) || days < 7 || days > 3650) return null;
  return { days, minutes: zh?.[1] === "每周" || en?.[1].toLowerCase() === "weekly" ? 10080 : 1440 }; // i18n-ignore input grammar
}
