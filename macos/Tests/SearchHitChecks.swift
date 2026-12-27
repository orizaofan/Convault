import Foundation

@main struct SearchHitChecks {
    static func main() throws {
        let json = """
        {"items":[
          {"type":"message","conversation_id":"conv_1","conversation_title":"周报","excerpt":"预算 A+B","message_id":"m","message_seq":7},
          {"type":"attachment","conversation_id":"conv_1","conversation_title":"周报","excerpt":"表.xlsx","message_seq":8,"attachment_id":"att_2","filename":"表.xlsx"},
          {"type":"content","conversation_id":"conv_1","conversation_title":"周报","excerpt":"第二季度","message_seq":8,"attachment_id":"att_2","filename":"表.xlsx"},
          {"type":"conversation","conversation_id":"conv_2","conversation_title":"计划","excerpt":"计划"}
        ],"next_cursor":null}
        """
        let hits = try SearchHit.decode(Data(json.utf8))
        let server = ServerLocation(address: "https://vault.example.com")!
        precondition(hits.map(\.title) == ["预算 A+B", "表.xlsx", "表.xlsx", "计划"])
        precondition(hits.map(\.detail) == ["周报", "周报", "周报 · 第二季度", "会话"])
        precondition(hits.map { server.url(for: $0.destination).fragment } ==
                     ["/c/conv_1/m/7", "/c/conv_1/m/8/a/att_2", "/c/conv_1/m/8/a/att_2", "/c/conv_2"])
        let none = try SearchHit.decode(Data(#"{"items":[]}"#.utf8))
        precondition(none.isEmpty)
        precondition((try? SearchHit.decode(Data("{}".utf8))) == nil)
        print("Passed quick search rows and destinations.")
    }
}
