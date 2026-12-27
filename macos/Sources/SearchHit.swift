import Foundation

/// One row of /api/search, reduced to what the quick search panel shows and opens.
struct SearchHit: Decodable, Equatable {
    let type: String
    let conversationID: String
    let conversationTitle: String
    let excerpt: String
    let messageSeq: Int?
    let attachmentID: String?
    let filename: String?

    enum CodingKeys: String, CodingKey {
        case type, excerpt, filename
        case conversationID = "conversation_id", conversationTitle = "conversation_title"
        case messageSeq = "message_seq", attachmentID = "attachment_id"
    }

    static func decode(_ data: Data) throws -> [SearchHit] {
        struct Page: Decodable { let items: [SearchHit] }
        return try JSONDecoder().decode(Page.self, from: data).items
    }

    var title: String {
        let name = filename ?? (type == "conversation" ? conversationTitle : excerpt)
        return name.isEmpty ? conversationTitle : name
    }

    var detail: String {
        switch type {
        case "conversation": return "会话"
        case "content": return excerpt.isEmpty ? conversationTitle : conversationTitle + " · " + excerpt
        default: return conversationTitle
        }
    }

    var symbol: String {
        switch type {
        case "conversation", "description": return "bubble.left.and.bubble.right"
        case "attachment", "content": return "doc"
        default: return "text.bubble"
        }
    }

    var destination: ServerLocation.Destination {
        guard let messageSeq else { return .conversation(conversationID) }
        return .message(conversationID, messageSeq, attachment: attachmentID)
    }
}
