import Foundation
import Testing

@testable import CrowiKit

@Suite("Collab editor messages")
struct CollabEditorMessageTests {
    /// The bridge delivers Foundation objects, so the fixtures go through JSON.
    private func decode(_ json: String) throws -> CollabEditorMessage? {
        let body = try #require(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        return CollabEditorMessage.decode(body)
    }

    @Test func decodesEveryType() throws {
        #expect(try decode(#"{"type":"loaded"}"#) == .loaded)
        #expect(try decode(#"{"type":"ready","length":12}"#) == .ready(length: 12))
        #expect(try decode(#"{"type":"status","status":"connected"}"#) == .status(.connected))
        #expect(try decode(#"{"type":"sync","synced":true,"unsent":true,"text":"a"}"#) == .sync(synced: true, unsent: true, text: "a"))
        #expect(try decode(#"{"type":"sync","synced":false,"unsent":false,"text":null}"#) == .sync(synced: false, unsent: false, text: nil))
        #expect(try decode(#"{"type":"readonly","readonly":true,"replacing":false}"#) == .readonly(readonly: true, replacing: false))
        #expect(try decode(#"{"type":"diverged","text":"a"}"#) == .diverged(text: "a"))
        #expect(
            try decode(#"{"type":"stopped","reason":"gone","text":"a","keep":true}"#) == .stopped(reason: .gone, text: "a", keep: true))
        #expect(try decode(#"{"type":"page-changed","reason":"page-renamed"}"#) == .pageChanged(reason: "page-renamed"))
        #expect(try decode(#"{"type":"error","message":"x"}"#) == .error(message: "x"))
    }

    @Test func dropsOnlyTheBrokenPeers() throws {
        let message = try decode(
            #"""
            {"type":"peers","peers":[
              {"clientId":1,"id":"u1","username":"a","name":"A","image":null,"color":"hsl(1 70% 55%)"},
              {"clientId":"2","id":"u2","username":"b","name":"B","color":"#000000"},
              3
            ]}
            """#)

        #expect(message == .peers([CollabPeer(id: 1, userId: "u1", username: "a", name: "A", image: nil, color: "hsl(1 70% 55%)")]))
    }

    @Test(arguments: [
        #"{}"#,
        #"{"type":"focus","focused":true}"#,
        #"{"type":"status","status":"sleeping"}"#,
        #"{"type":"sync","synced":1,"unsent":false}"#,
        #"{"type":"sync","synced":true,"unsent":true,"text":null}"#,
        #"{"type":"readonly","readonly":"true","replacing":false}"#,
        #"{"type":"peers","peers":{}}"#,
        #"{"type":"diverged"}"#,
        #"{"type":"stopped","reason":"other","text":"","keep":false}"#,
        #"{"type":"stopped","reason":"gone","text":"","keep":0}"#,
        #"{"type":"page-changed","reason":1}"#,
    ])
    func dropsUnknownAndMistypedMessages(json: String) throws {
        #expect(try decode(json) == nil)
    }

    @Test func aReadyWithoutANumberStillCounts() throws {
        #expect(try decode(#"{"type":"ready","length":true}"#) == .ready(length: nil))
    }
}
