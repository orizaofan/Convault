# Forwarding selected messages

Select several messages and forward them together as one **conversation-record card** (对话记录):

- **To a conversation:** this one or another, as reference material.
- **Into an existing task:** the card is added as a follow-up's material ("附上转发的对话记录作为参考。").
- **Into a new task:** with your explicit instruction and an executor.

How to use it: a message's ⋯ menu → 选择并转发…, tick further messages, then 转发…. Messages come from
one conversation at a time, at most 50.

## What the card keeps

- Each message's speaker (你, the agent's token name, the IM sender, and the reported original
  author), its time, its text and its files, in the original order.
- The text as it was when forwarded. The card says "原消息之后被编辑过" (edited later) if the original
  changes.
- A note you add. No generated summary is mixed into the original text.

The card's message text is a plain transcript, so search and exports find it. Agents see the card as
`forward` in `get_messages`, labelled as quoted reference material. Forwarding is never an instruction
to run what it quotes or to redo old tasks. A new task's instruction is always the one you write.

## Scope and access

- **Same conversation:** files are referenced, not copied. The card shows them as long as they exist.
- **Another conversation:** an explicit share of exactly the selected messages.
  - Their text is copied into the card.
  - Their files are copied into the destination as new attachments. Each has its own id and the
    provenance `forwarded`, and two files with the same name stay two files. Convault stores one blob
    per attachment and removes it when that attachment is deleted, so sharing a blob safely is not
    supported and the bytes are copied.
  - The dialog says which agents can read the destination.
  - Access to the source conversation is not granted. Agents that cannot read the source see the
    card without source ids, and nothing else of the source.
- **Retries:** forwarding again with the same request id returns the same card and copies nothing
  twice.

## Edits, deletion, withdrawal

- **Editing the source:** the card keeps the forwarded wording and flags the later edit. The card
  itself cannot be edited (forward again instead).
- **Deleting a source message, file or conversation:**
  - its entries in every card lose their text, and the copies of its files are deleted;
  - the card's transcript is rebuilt, and exports that contain the card are withdrawn.

  A card is never a way back to content you deleted.
- **Withdrawing a share:** delete the card in the destination. That removes its copies.
- **Losing access:** removing an agent's access to the source changes nothing in the destination.
  The card was an explicit share into a conversation that agent may read.

Not in this release: importing chats from external platforms, or automatic capture from AI
platforms.
