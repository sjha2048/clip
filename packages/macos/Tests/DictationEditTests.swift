// Where an utterance lands, checked on the draft that comes out.
import Foundation

/// The draft after dictating into it. `^` marks the caret, or `[` `]` the selection, in `old`. `new` is
/// the draft as it is by then, `selection` where its caret is (the end unless said).
private func dictate(_ words: String, into old: String, now new: String? = nil, caret: Int? = nil) -> String {
    var plain = old
    var anchor = NSRange(location: 0, length: 0)
    if let mark = plain.range(of: "^") {
        anchor.location = plain[..<mark.lowerBound].utf16.count
        plain.removeSubrange(mark)
    } else if let open = plain.range(of: "[") {
        anchor.location = plain[..<open.lowerBound].utf16.count
        plain.removeSubrange(open)
        let close = plain.range(of: "]")!
        anchor.length = plain[..<close.lowerBound].utf16.count - anchor.location
        plain.removeSubrange(close)
    }
    let draft = new ?? plain
    let selection = new == nil ? anchor : NSRange(location: caret ?? draft.utf16.count, length: 0)
    let edit = DictationEdit.place(words, anchor: anchor, in: plain, now: draft, selection: selection)
    return (draft as NSString).replacingCharacters(in: edit.range, with: edit.text)
}

@MainActor
private func expect(_ result: String, _ wanted: String, line: Int = #line) {
    // By code unit, so that two spellings of an accent differ.
    check(result.utf16.elementsEqual(wanted.utf16), "got \(result.debugDescription)", line: line)
}

@MainActor
func runDictationEditTests() async {
    await test("edit: at the caret, spaced on both sides only where needed") {
        expect(dictate("big", into: "a ^dog"), "a big dog")
        expect(dictate("big", into: "a^ dog"), "a big dog")
        expect(dictate("big", into: "a^dog"), "a big dog")
        expect(dictate("hello", into: "^"), "hello")
        expect(dictate("  hello \n", into: "say^"), "say hello")
        expect(dictate("hello", into: "^world"), "hello world")
    }

    await test("edit: a selection is replaced") {
        expect(dictate("cat", into: "a [dog] here"), "a cat here")
        expect(dictate("new", into: "[old text]"), "new")
    }

    await test("edit: brackets, punctuation and newlines take no space") {
        expect(dictate("hello", into: "(^)"), "(hello)")
        expect(dictate("hello", into: "say ^, then"), "say hello, then")
        expect(dictate(", and more", into: "this^"), "this, and more")
        expect(dictate(".", into: "done^ Next"), "done. Next")
        expect(dictate("two", into: "one\n^\nthree"), "one\ntwo\nthree")
        expect(dictate("one", into: "^\ntwo"), "one\ntwo")
    }

    await test("edit: straight quotes are read as opening or closing") {
        expect(dictate("hello", into: "say \"^\""), "say \"hello\"")
        expect(dictate("then", into: "\"yes\"^"), "\"yes\" then")
        expect(dictate("say", into: "^\"yes\""), "say \"yes\"")
    }

    await test("edit: typing after the caret leaves the place where it was") {
        expect(dictate("big", into: "a ^dog", now: "a dog barks"), "a big dog barks")
        expect(dictate("cat", into: "a [dog] ran", now: "a dog ran off"), "a cat ran off")
    }

    await test("edit: typing before the caret moves the place along") {
        expect(dictate("big", into: "see a ^dog", now: "I see a dog"), "I see a big dog")
        expect(dictate("cat", into: "see a [dog]", now: "I see a dog"), "I see a cat")
        expect(dictate("big", into: "see a ^dog", now: "a dog"), "a big dog")
    }

    await test("edit: typing at or over the place deletes nothing and goes to the caret") {
        expect(dictate("today", into: "fix it^", now: "fix it now"), "fix it now today")
        expect(dictate("cat", into: "a [dog] ran", now: "a wolf ran"), "a wolf ran cat")
        expect(dictate("cat", into: "a [dog] ran", now: "a dogs ran", caret: 6), "a dogs cat ran")
        expect(dictate("big", into: "hello ^world", now: "hello new world", caret: 10), "hello new big world")
        expect(dictate("new", into: "[old text]", now: ""), "new")
    }

    await test("edit: emoji and combining marks are never split") {
        expect(dictate("ok", into: "👍^", now: "so 👍"), "so 👍 ok")
        expect(dictate("ok", into: "a 👨‍👩‍👧 ^b", now: "a 👨‍👩‍👧 b 🎉"), "a 👨‍👩‍👧 ok b 🎉")
        // Both emoji begin with the same code unit, so the change seems to start inside the pair.
        expect(dictate("ok", into: "^😀", now: "😁", caret: 1), "ok 😁")
        expect(dictate("ok", into: "a^", now: "ae\u{301}", caret: 2), "ae\u{301} ok")
        expect(dictate("é", into: "cafe\u{301} ^now"), "cafe\u{301} é now")
    }

    await test("edit: a respelled accent counts as a change and shifts the place") {
        expect(dictate("ok", into: "é ^x", now: "e\u{301} x"), "e\u{301} ok x")
    }
}
