// xcrun swiftc macos/Sources/{ServerLocation,DesktopSession,TaskMenu}.swift macos/Tests/TaskMenuChecks.swift -o /tmp/ConvaultTaskMenuChecks && /tmp/ConvaultTaskMenuChecks
import Foundation

@main struct TaskMenuChecks {
    static func main() throws {
        // A failed delivery can be a new result. The API's broader attention count also includes additions.
        let json = """
        {"attention":3,"sections":[
          {"key":"additions","items":[{"work_item_id":"wi_3","conversation_id":"conv_2","title":"补充"}]},
          {"key":"new_results","items":[{"work_item_id":"wi_2","conversation_id":"conv_1","title":"交付","phase":{"code":"failed","new_result":true}}]},
          {"key":"needs_you","items":[{"work_item_id":"wi_1","conversation_id":"conv_1","title":"问题","excerpt":{"text":"是否继续？"}},
                                     {"work_item_id":"wi_1","conversation_id":"conv_1","title":"问题"}]},
          {"key":"stuck","items":[{"work_item_id":"wi_5","conversation_id":"conv_2","title":"分工"}]},
          {"key":"recent","items":[{"work_item_id":"wi_4","conversation_id":"conv_2","title":"已看"}]}
        ]}
        """
        let snapshot = try TaskMenuSnapshot(Data(json.utf8))
        precondition(snapshot.items[.questions]?.count == 1)
        precondition(snapshot.items[.questions]?.first?.excerpt?.text == "是否继续？")
        precondition(snapshot.items[.results]?.count == 1)
        precondition(snapshot.contains(.stuck, conversationID: "conv_2", workID: "wi_5"))
        precondition(snapshot.contains(.results, conversationID: "conv_1", workID: "wi_2"))
        precondition(!snapshot.contains(.results, conversationID: "conv_2", workID: "wi_2"))
        let empty = try TaskMenuSnapshot(Data(#"{"sections":[{"key":"needs_you","items":[]},{"key":"new_results","items":[]}]}"#.utf8))
        precondition(empty.items.values.allSatisfy(\.isEmpty))
        let incomplete = Data(#"{"sections":[{"key":"needs_you","items":[]}]}"#.utf8)
        precondition((try? TaskMenuSnapshot(incomplete)) == nil)
        print("Passed task menu grouping, deduplication, failed unread results, empty and unavailable responses.")
    }
}
