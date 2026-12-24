"""Compatibility for clients predating check_correction. Do not add new language rules here."""
from __future__ import annotations

import re

# Match a statement about the quoted fact, not an edit instruction embedded in a draft.
_CHANGE = re.compile(
    r"^(?:(?:再|再次|重新)?更正(?!说明|示例|模板|写法)|纠正|勘误|修正|更新口径|改口径|以此为准|correction\b)|"
    r"(?:原先|原来|之前|此前|刚才|上次|上面|前面).{0,60}(?:有误|不对|错了|写错|算错)|"
    r"(?:刚核对完|核实过|已核对)[，,：:\s]*确定是|"
    r"(?:确认|核实|核对)(?:过了?|了|后)?[，,：:\s]*(?:实际|最终|正确|确切)?\s*(?:应为|改为|应是|是|为|(?=\d))|"
    r"^(?:我)?(?:刚刚?|刚才|重新)?(?:查|核实|核对|确认)(?:过了?|了|完了?)(?:一下)?[，,：:\s]*"
    r"[^，,。！？?；;\n]{0,24}?(?:其实|实际|最终|正确)(?:上)?\s*(?:是|为|应为|应是)\s*[^，,。！？?；;\s]|"
    r"(?:应为|应改为|有误[，,：:]|说错了|写错了|算错了)|是.{1,32}[，, ]+不是|不是.{1,40}[，, ]*而是|"
    r"^(?:把|将|从)?\s*\d[^，,。！？：:\n]{0,12}改(?:为|成|到)\s*\d", re.I)
_UNCERTAIN = re.compile(
    r"[?？]|如果|要是|假[如设]|假定|试算|举例|例如|比如|示例|暂定|考虑|能否|是否|可能|建议|"
    r"先不改|不用更正|不用改|没说错|没写错|没算错|并非|还没确认|未确认|待确认|不确定|不要更正|无需更正|"
    r"请更正|可否|要不要|[吗呢吧][。！!\s]*$")
# A hold is a veto before scheduling. Limit bare "未定" to the corrected value
# or a separate qualifier: "22 点开始，恢复时间未定" still corrects the start.
_HOLD = re.compile(
    r"(?:(?:先|暂时?|目前)不|(?<![分类级性])别|不要|勿|不必)\s*(?:再|急着)?(?:改|修订|修改|动|更新|更正|调整|处理|核对)|"
    r"暂缓|先放一放|(?:仅供|仅作|只供|只是|仅限|只作)(?:内部)?(?:讨论|探讨|参考|假设|预估)|"
    r"(?:等|待)[^，,。！？；;\n]{0,12}(?:确认|回复|核实|拍板)(?:后|了)?再(?:说|改|修改|更新|调整|处理)|"
    r"(?:还|尚|暂)?(?:没(?:有)?|未|待)(?:最终)?(?:核实|核准|确认|拍板|敲定)|"
    r"(?:数字|数值|数据|数量|人数|订单数|这个数|结果|口径|这事)(?:还|尚|暂)?(?:没(?:有)?定|未定|待定)|"
    r"(?:等|待)[^，,。；;：:\n]{0,10}(?:拍板|确认|核实|核准)(?:[了后])?[。！!，,；;\s]*$|"
    r"(?:^|[，,。；;：:\n])\s*(?:还|尚|暂)?(?:未定|待定|没定|未敲定|没敲定|未最终确认|在?等[^，,。；;\n]{0,8}回复)")
# Only strip a trailing request to *check the consequences*. A question about
# whether the correction itself is true must still fail the certainty test.
_FOLLOWUP = re.compile(
    r"[，,。！!；;\n]\s*(?:请问|请|麻烦|能否|可否|能不能|能|可以)?(?:帮忙|帮我|帮我再|帮)?"
    r"(?:(?:核对|核算|复核|重算|检查|看(?:一?看|一下|下)影响)(?:一下)?(?:影响|相关内容|其他地方)?|"
    r"(?:(?:看(?:一?看|一下|下)|核对|检查|列出|指出)(?:一下)?)?(?:还?有)?(?:哪些(?:地方|内容|材料|稿件|部分|项)|哪里|哪儿)"
    r"(?:(?:需要|要|需|得)(?:修改|改动?|调整|更新)|(?:会)?受(?:到)?影响)|"
    r"(?P<advice>(?:给出?|提供)(?:个|一些|点)?(?:调整|修改)?建议|怎么(?:改|调整)))"
    r"[吗呢吧]?[?？。！!\s]*$")
_VERIFY_ONLY = re.compile(r"(?:只|只需|仅|仅需)(?:帮我)?(?:核对|核算|复核|检查|更新测算|算|提供参考|给建议)|不用安排|无需安排")


# Only separate an explicitly different weekday. A qualification of the
# same number (or of the whole plan) still vetoes the check.
_DAY = r"(?:周|星期|礼拜)([一二三四五六日天])"
_OTHER_DAY = re.compile(
    r"[，,。；;\n]\s*" + _DAY + r"(?:的)?(?:订单数?|数量|人数|数据|数字|安排)?"
    r"(?:还|尚|暂|先)?(?:没(?:有)?确认|未确认|待确认|没定|未定|没核实|未核实|别改|不改)[。！!\s]*$")


def _split_scope(statement: str) -> tuple[str, str]:
    """Separate a hold on a different day without discarding it from the review."""
    other = _OTHER_DAY.search(statement)
    if other:
        first = statement[:other.start()]
        days = re.findall(_DAY, first)
        if (len(days) == 1 and days[0].replace("天", "日") != other[1].replace("天", "日")
                and re.search(_DAY + r"[^，,。；;\n]*\d", first)):
            return first, other[0]
    return statement, ""


def is_correction(text: str) -> bool:
    statement, _ = _split_scope(_FOLLOWUP.sub("", text).strip())
    return bool(statement and _CHANGE.search(statement) and not _HOLD.search(statement)
                and not _UNCERTAIN.search(statement))


def review_context(text: str) -> tuple[bool, str, bool]:
    followup = _FOLLOWUP.search(text.strip())
    _, other_day = _split_scope(_FOLLOWUP.sub("", text.strip()).strip())
    return bool(followup or other_day or _VERIFY_ONLY.search(text)), other_day, bool(followup and followup.group("advice"))
