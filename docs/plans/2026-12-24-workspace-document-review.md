# Workspace document review

The desktop Files panel already opens HTML and Markdown beside the conversation. Document review extends those file tabs and shares the Markdown renderer and local image authorization with the existing previews. It follows the Canvas and Reader interactions in DS-Bot [#2280](https://github.com/Fei-Craft/DS-Bot/pull/2280).

Reader builds its outline from rendered headings and remembers the reading position while the document reloads. A selected passage can be added as a quote to the writable composer in the same conversation. The quote carries the displayed file path and preserves the existing draft. Ask about passage opens an editable question with an explicit Send action. The same chat send pipeline checks that the preview's conversation and execution are still current before dispatch.

HTML and Markdown Changes compare the current complete file with the first complete version loaded in the tab or the version the user marked reviewed. Snapshots live in renderer memory and are tied to the tab's file and conversation. Large comparisons yield to the renderer and cancel on tab close or further edits. Changes use the same line rendering as the turn review panel.

The HTML preview has Fit, Phone (390 CSS pixels), and Tablet (768 CSS pixels) widths. It uses the existing isolated iframe. Scripts still require opt-in for the given document, and the viewport selection has no effect on the sandbox or content security policy.

In a Bot's own chat, `open_document({path})` lets the Bot show a workspace HTML or Markdown file in Files when the user asks to see it. The Host authorizes the path using the conversation workspace. The local desktop handles the request only while it shows that conversation. The file opens with the standard preview, including the existing script opt-in.

Canvas resolves relative HTML links and stylesheet, raster image, and WOFF/WOFF2 files under the entry document’s directory in the current workspace. The Host revalidates the active root and drops sensitive names, symlinks, unsupported formats, and oversized files. Resources are embedded in the same opaque iframe. A trusted click opens a related page in Files, retains its fragment, and keeps the permissions of the new page separate. The static frame authorizes the fixed navigation handler by content hash. User document scripts still require their own document opt-in.
