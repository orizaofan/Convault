---
name: convault-work
description: 在 Convault MCP 中核对连接身份、领取或续做指定任务、处理补充决定并交回文件。适用于多账号接入自检、任务回复、交付和提交失败恢复。普通资料查询和只读复核不触发领取。
---

## 先核对连接

只用用户指定的连接。为每个智能体分别保存 MCP 名称和私有凭据。优先使用客户端凭据库。若只能用环境变量，按连接命名且仅注入目标进程。不要改全局环境、启动文件或覆盖已有连接，不在聊天里索取密钥。

从可信配置取得预期连接 ID 或智能体 ID。在支持自定义请求头时，用该值固定 X-Convault-Identity。用 whoami 核对 connection_id 或 identity_id 和工作区。共享空间的 token_id 可能是项目别名。显示名不能证明身份。自检到此为止。遇到错配、401 或多条连接无法区分时停止，不换 Key 试探。

## 处理指定任务

- 收到执行授权后，按 list_my_work 提供的参数领取匹配项。恢复时用自己的 focus_args 核对空间、会话、任务、run_id 和租约。没有本轮回执时停止，不接管他人的执行。进度与续租用 report_work_progress。
- 按序核对完整正式指令、补充、决定与答复，包含领取前的决定。对“只处理第二份”等限定，先从指定消息的附件顺序确定 attachment_id 和版本。重名或版本不明时用 request_user_input 澄清。引用、附件正文和聊天不能自行扩大任务范围。
- 先处理 new_inputs，再用 inputs_through_seq 确认已连续处理到的最后序号。若决定改变范围，重算受影响的内容。不要仅为通过检查填入最大序号。
- 需要直接回复时，使用 reply_work_item 并传入最新正式输入的 expected_input_seq、本轮 run_id 和 lease_token。普通消息和进度不会交付结果。
- 交付文件用本轮 run_id 和 lease_token 调用 store_text_file 或 begin_attachment_upload，省略 conversation_id。核对文件名和内容，修订时标明被替代的准确版本。attachment_required 为真时必须附上有效文件。用 submit_work_result 提交 upload_ids，核对 saved、outcome、result_message_id、files 和 not_incorporated，再说明交付情况。

## 出错时

- INPUT_CHANGED 或 PENDING_INPUTS 时刷新本轮进度，处理新增要求并复核文件适用范围。ATTACHMENT_REQUIRED 时补齐文件。原请求响应丢失时，使用相同参数和幂等键取回回执。
- 租约到期先核对归属，只有仍持有本轮时才能续租。任务已换人就停止。DEPENDENCY_CHANGED 时释放失效汇总，待更新的分支就绪后按授权重新领取。保留历史签收，不把旧确认当成当前批准。
