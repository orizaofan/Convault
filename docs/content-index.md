# Content index (内容索引): searching inside files

Convault can extract the text of attachments and recognise text in images and scanned PDF pages
(OCR), so that search (web and MCP `search_content`, type `content` / 文件内容) finds the original
file. It is keyword search over extracted text, on this server only: no vector database,
embeddings, generated answers, image similarity or scene recognition.

## Using it

1. Open a conversation → **文件**. The **内容索引** section at the top shows how many files are
   searchable, e.g. `5 / 8 个文件的内容可搜索 · 2 个待索引 · 1 个格式不支持`.
2. Press **建立内容索引** (the first time) or **更新索引（N 个文件）** (when files were added or a
   retry is useful), or enable the per-conversation **新文件自动提取内容** (`auto_index`) switch so newly
   sent supported files are queued automatically (authorized Steward / `organize` passes may also queue
   indexing for conversations in their scope). Without `auto_index` or a Steward rule, uploading a file
   never starts extraction by itself.
3. Processing runs in the background; the section shows `正在提取内容，还剩 N 个文件 · 当前「…」第
   x / y 页` and **取消**. The conversation stays fully usable meanwhile.
4. Each file row says what is stored and what is searchable, e.g. `已存储 · 内容可搜索（文字识别） ·
   2 页`, `已存储 · 未建立内容索引`, `已存储 · 未提取内容：不支持此格式`, `已存储 · 内容提取失败：PDF
   有密码保护…`, with **重新提取** where a retry can help. Storing the original never depends on
   extraction.
5. Search (🔍, or 搜索 in the conversation) with type **文件内容**, or all types. A result shows the
   original filename, a highlighted excerpt, the PDF page (`第 2 页（另有第 5、7 页也匹配）`) — only
   PDFs have pages; nothing is guessed for other files — a thumbnail for images, and for OCR text the
   note `图片文字识别结果，可能有误`. Opening it scrolls to the source message with the file
   highlighted; **预览图片** / **下载原文件** give the original.

## Supported files

| type | how | location reported |
|---|---|---|
| PDF with a text layer | text of every page (pypdfium2) | page number |
| scanned PDF pages (no usable text layer, contains an image) | OCR of the page rendered at 200 dpi | page number |
| Word `.docx` | paragraphs, tables, text boxes, footnotes/endnotes (document order) | — |
| Excel `.xlsx` | sheet names and cell values across worksheets (bounded XML/zip reader) | — |
| PowerPoint `.pptx` | slide text shapes, tables and speaker notes in slide order | — |
| `.txt`, `.md`, `.markdown` | UTF-8 (with/without BOM), UTF-16 with BOM, GB18030/GBK | — |
| PNG, JPEG, WebP, BMP, GIF (first frame) | OCR | — |

Not extracted (stored and downloadable as before, shown as 不支持此格式): legacy binary `.doc` / `.xls` / `.ppt`,
HEIC/TIFF/SVG, generic ZIP/TAR archives, audio/video, other types; text embedded as images inside Office documents;
PDF pages whose text is drawn as vector outlines. The type is the one the server detected from the
bytes, not the declared one.

OCR: [RapidOCR](https://github.com/RapidAI/RapidOCR) 3.10 with the PP-OCRv6 models that ship inside
the package, on onnxruntime (CPU), simplified/traditional Chinese and English in one pass. Chosen
over Tesseract 5.5 (`chi_sim+eng`) after a comparison on the same synthetic samples (2 CPUs):

| sample | Tesseract | RapidOCR |
|---|---|---|
| screenshot, Chinese/English contract text | 25% (layout scrambled) | 100% |
| small 13 px text | 96% | 100% |
| rotated, blurred, noisy photo (JPEG q68) | 68% | 98% |
| scanned page | 98.5% | 100% |
| English invoice | 100% | 100% |
| screenshot rotated 90° | 0% | 100% |
| time per image / peak memory | 1–3 s / 65 MB | 3–9 s / ~600 MB |

### Observed OCR limitations (synthetic samples, release image, 2 CPUs)

- Accuracy is high but not perfect: a 2560×1440 screenshot of 13 px text 92.6% (18 s), the noisy
  photo 98% (`申请部门` read as `申请部内`). Search is literal, so a misread character makes that word
  unfindable; check the original before relying on an exact figure.
- Spaces inside lines are often dropped (`6222 0210 0112` → `622202100112`) and Chinese line
  breaks are joined, so search for numbers without their spaces or as separate terms.
- Upside-down (180°) images: the English line was recognised, Chinese came out garbled (11%).
  Rotated by 90° and slightly skewed images are fine.
- Traditional Chinese, vertical Chinese text, light-grey text, a noisy background and 9 px text
  were recognised fully in the tests. Handwriting, stylised fonts and real camera photos were not
  tested (no non-sensitive samples); expect lower accuracy.
- A scanned A4 page takes ~8–10 s (dense text, 2 threads); the limits below apply.

## Limits and isolation

All configurable through the environment (`INDEX_*`, `backend/app/config.py`):

| limit | default | result when exceeded |
|---|---|---|
| file size PDF/DOCX | 200 MB | 不支持 (too large) — no work queued |
| text file | 20 MB; images 50 MB | 不支持 (too large) |
| image pixels | 50 megapixels (decompression bombs are refused before decoding) | failed `image_too_large` |
| PDF pages | 1,000 | partial `page_limit` (first 1,000 pages searchable) |
| OCR pages per PDF | 100 | partial `ocr_page_limit` |
| extracted text | 2,000,000 characters | partial `char_limit` |
| DOCX `document.xml` uncompressed | 200 MB (zip bombs) | failed `too_large` |
| time per file | 900 s | failed / partial `timeout` (pages done so far are kept) |
| memory per extraction process | 3 GiB of address space on Linux or resident memory on macOS | failed or partial `memory` / `crashed` |

Isolation:

- The `indexer` container (`python -m app.worker --role indexer`) runs only content-index jobs:
  2 CPUs, 3 GB memory, 256 processes, read-only root filesystem and **read-only** files volume, no
  capabilities, no `env_file` (no admin password or writable cloud credentials; MinIO uses a separate bucket/prefix-scoped read-only identity), and only an **internal**
  Docker network (the database; no internet). The app and the main worker are unaffected by its
  load: during a test run with hostile files and a 48-megapixel photo, `/readyz` stayed at 14 ms
  median / 58 ms max and a 5 MB upload took 0.16 s; the indexer peaked at 850 MB.
- Each file runs in a separate decoder process (`python -m app.extraction`) with a clean
  environment (no database URL), a CPU limit (`RLIMIT_CPU`), disabled file writes (`RLIMIT_FSIZE=0`)
  and a wall-clock deadline (`app/child_process.py`). Linux enforces the address-space limit through
  `RLIMIT_AS`. On native macOS, the parent samples the decoder's resident memory (RSS) every 25 ms
  and terminates its process group on the first sample above the limit. Cancellation and deletion
  also stop the decoder. It reads the original file and prints the text; the parent writes the result.
- onnxruntime ≥ 1.31 records usage telemetry for upload to Microsoft unless `ORT_DISABLE_TELEMETRY`
  is set; it is set in the image and in the child's environment (verified: without it the runtime
  writes a telemetry event store, with it nothing). The internal network would block any upload
  anyway. Nothing is sent to an external service.

## Consistency

- Data: `attachment_contents` (one row per file: state, run id, pages, error, which file version
  the text came from) and `attachment_text_chunks` (one PDF page, one image, or a ~2,000-character
  segment with 200 characters of overlap; trigram-indexed). Both are derived, rebuildable data:
  `ON DELETE CASCADE` from the attachment, never exported, and dropping them (migration downgrade)
  loses nothing original.
- Mapping: chunk → attachment (→ message → conversation) plus `chunks_sha256` = the SHA-256 of the
  original the text was extracted from. Search uses a chunk only while that equals the
  attachment's checksum, and only for sent, undeleted attachments of conversations the caller may
  read (the same SQL conditions and token scope as every other result type).
- **Deletion** of a file, message or conversation removes its content results at once (the search
  query excludes deleted sources); the purge job then deletes the derived rows with the attachment.
- **Deletion or cancellation during processing**: the parent checks every ~2 s and kills the
  extraction; the final write holds `FOR SHARE` on the attachment row (deletion takes `FOR UPDATE`)
  and requires the run id to still be current, so a result for a deleted or cancelled file is
  discarded, never written.
- **Retries** never duplicate work: a file already queued or running is not queued again; each
  request gets a new run id and only that run may write. A re-run keeps the previous text
  searchable until it is replaced in one transaction.
- **Worker restarts**: the job is leased; a restarted indexer releases the jobs it held and picks
  them up again (tested: restart at page 2 of 14 → completed). A file whose job keeps dying is
  marked failed after 3 attempts; rows whose job vanished are failed by a periodic check.
- **Which files need an update**: never indexed, cancelled, failed for a transient reason
  (timeout, memory, crash, interruption), or indexed by an older extractor version. Permanent
  failures (corrupt, encrypted, too large) are not re-offered by 更新索引 but can be retried with
  重新提取.

## Search performance

Measured on 2026-11-05 against a synthetic dataset in a PostgreSQL test container: 100 conversations, 10,000 indexed files × 12 chunks =
120,000 chunks of 1,000 random Chinese characters (1.2 GB table and trigram index). Whole service
call, median of 5 warm runs:

| query | content only, all conversations | token with 10 conversations | all types, all conversations |
|---|---|---|---|
| any term of 3+ characters (rare, absent, unique marker, latin) | 10–15 ms | 10–12 ms | 16–32 ms |
| 1 character, common (`的`) | 750 ms | 123 ms | 880 ms |
| 2 characters, common in this data / rare / absent | **5 s → incomplete** | 530–650 ms | **5 s → incomplete** |

Terms of 3+ characters are answered from the trigram index (candidate files first). With only
1–2 character terms there are no trigrams; files are walked newest first, which stops early when
the term is common, but a rare or absent short term reads every chunk (~3 s just to read 1.2 GB
here). When the file-content part reaches the 5 s statement timeout, it is left out and the
response carries `incomplete: {content: "timeout", message}`; the web page shows
「文件内容搜索超时，未包含文件内容结果：请使用 3 个字以上的关键词或缩小范围」 above the other results, which
are complete. Narrowing to one conversation, a token scope or a longer term avoids it. Production
holds a few dozen files today; the limit matters from roughly 100,000 chunks (about 50,000 PDF
pages or images) upward.

Server-side prepared statements are disabled (`prepare_threshold=None`): after five executions
psycopg would prepare a query, and PostgreSQL's generic plan for `ILIKE $pattern` scanned the whole
trigram index (6.9 s instead of 50 ms in this benchmark). This applies to every query.

## Permissions

- Starting, cancelling and viewing indexing: the logged-in web user only
  (`GET/POST /api/conversations/{id}/content-index`, `POST …/content-index/cancel`); bearer tokens
  get 403. There is no MCP tool for it; existing tokens gained no permission.
- Reading: content results need `read`, like the rest of search, and follow the token's
  conversation scope. Snippets are part of the results; previews, thumbnails and downloads go
  through the existing attachment endpoints and `/dl/` links with their checks. MCP
  `get_attachment` additionally reports `content_index` (state, searchable, method, pages).
