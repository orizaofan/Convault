import Foundation

@main
enum NoticeChecks {
    static func main() throws {
        func group(_ key: String, _ revision: String, status: String = "waiting", id: String = "work_1") -> [String: Any] {
            ["key": key, "total": 1, "items": [
                ["work_item_id": id, "conversation_id": "conv_1", "title": "隐私标题", "status": status,
                 "excerpt": ["message_id": revision]]
            ]]
        }
        func feed(_ groups: [[String: Any]]) throws -> NoticeFeed {
            let data = try JSONSerialization.data(withJSONObject: ["sections": groups])
            return try JSONDecoder().decode(NoticeFeed.self, from: data)
        }
        let first = try feed([group("needs_you", "a"), group("recent", "b")])
        let (initial, baseline) = first.changes(since: nil)
        precondition(first.total == 1 && initial.summary == nil && baseline.count == 1)
        precondition(first.changes(since: baseline).0.summary == nil)
        let next = try feed([group("needs_you", "c"), group("new_results", "d", status: "failed"),
                             group("new_results", "e", status: "completed"), group("reviews", "f", id: "../bad")])
        let (change, history) = next.changes(since: baseline)
        precondition(change.summary == "1 项待处理，1 项执行失败，1 项有新结果")
        precondition(!history.joined().contains("隐私标题"))
        precondition(next.changes(since: history).0.summary == nil)
        precondition(first.changes(since: history).0.summary == nil)
        precondition(first.changes(since: (0..<520).map { String($0) }).1.count == 512)
        print("PASS  personal reminders, silent baseline, deduplication, result changes, safe links and bounded history")
    }
}
