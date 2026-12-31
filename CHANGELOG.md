# Changelog

All notable changes to Abu are documented here. Format based on [Keep a Changelog](https://keepachangelog.com/).

> This file is the **English canonical** changelog — it drives the GitHub Release
> and the English update notes. The Chinese counterpart is
> [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md); keep both in sync per release (see
> `RELEASING.md`). Entries before v0.31.0 predate this split and remain bilingual.

## v0.63.0 · 2026-12-31

### Features

**Running tasks in the cloud**

- **Run tasks on your own server.** In Settings → Cloud choose “Connect a server”, run the command it shows on the server, then enter the address and the pairing code. A new task can then run in the cloud: it goes on while your computer is off, and its results return to the folder on your computer.
- **Several kinds of server.** Use Linux (x64 and arm64), macOS 13.5 or later, Windows or Docker, with at least 2 cores, 4 GB of memory and 40 GB of disk. This version connects through the server address you enter, which your computer must be able to reach.
- **Keep the setup of your computer.** Memories, skills, experts, model services and connectors can be brought to the cloud when you connect, and later changes on the computer sync by themselves.
- **Move conversations between the computer and the cloud.** “Continue in the cloud” and “Move back to this computer” take along the conversation, its files, waiting messages and unfinished steps.
- **Run scheduled tasks and URL-triggered tasks in the cloud**, also while your computer is off.
- **Take over in the cloud browser.** A task that meets a sign-in, a verification or a payment waits for you and goes on when you are done.
- **Connect several computers to one server.** The sidebar of each computer lists the cloud conversations, and Settings shows the devices and can remove them.
- **Manage the server.** See its storage usage, update the server program, back up and restore. When a new version cannot start, the server returns to the previous version and its data by itself.

**Conversations and tasks**

- **Add instructions while a task runs.** A text message joins the running task at its next step, or can wait until the task has ended.
- **Conversation titles written by the model.** After the first reply, a title that sums up the conversation replaces the one cut from your message.
- **Steps and command approvals in plain language.** The original command stays available.
- **Search past conversations.** Abu can find earlier conversations by keywords in their text and read on in the original.
- **Set the thinking effort of each model.** Choose off, low, high or max; a model without a setting works as before.
- **Tasks manage their own Chrome tabs.** A task can open and close tabs of its own, and the tabs you opened stay.

**Office files and images**

- **New Word, PowerPoint and PDF skills.** They check the layout of what they make, and the PDF skill fills in forms.
- **A skill for Chinese official documents.** It makes Word files that follow GB/T 9704, with the page area, fonts, page numbers, red header and closing record.
- **Large Excel files open faster.** Reading a 10 MB workbook takes about 1 second, down from about 20.
- **An image generation skill.** It supports reference images, the sizes of Seedream 5.0 and an AI watermark setting. When Volcengine Ark cannot generate an image, Abu explains why and what to do.

### Fixes

- **Each project folder has its own memory.** Folders whose names differ only in Chinese characters could share one project memory. Each folder now has its own and keeps everything it had before the upgrade. The names of private memories no longer contain their text.
- **An unsuitable image no longer fails the whole conversation.** Every image is checked for dimensions, file size and format before it is sent, and a short note replaces one the model cannot take.
- **Conversations continue after reading PDF pages or Office images.** The conversation now keeps the image that was actually read.
- **Long command and web results keep their beginning and end.** The full text is saved to a file that Abu can read.
- **Compacted conversations leave room to go on** when the system content is large.
- **Chinese text in charts displays correctly.**
- **Hiding local paths leaves ordinary text alone**, such as words separated by a slash.

Full Changelog: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.62.0...v0.63.0

## v0.62.0 · 2026-11-29

### Features

- **Discover apps from the sidebar by default.** Settings → Labs → Apps lets you turn the entry off or back on. Abu keeps your saved choice when you upgrade.
- **Play videos in conversations.** Open MP4 and WebM files directly in Abu to review media alongside the conversation that produced it.
- **Edit images without leaving the conversation.** Add text, annotations and drawings, keep an editing draft, and undo changes while preparing the image.
- **Edit selected areas with Seedream 5.0 Pro and Flash.** Brush over one or more parts of the image and describe the change. Your selections stay in the draft when you switch image services.
- **Compare and save image edits.** Review the original and edited image together before saving the result, so you can check the changes before using it.
- **Keep media when branching a conversation.** New branches retain the images, videos and editing materials needed to continue the work independently.

### Fixes

- **Model capability badges stay in one column.** A reserved checkmark position keeps image-capable labels aligned when the selected model changes.
- **Approval modes use concise descriptions.** Each option explains its behavior in one sentence.
- **Completed conversation history opens in position.** The work process is measured in its collapsed state from the first frame, keeping the history from jumping as it opens.
- **macOS updates show verification and restart preparation.** Background-process shutdown waits up to 10 seconds; preparation failures offer a retry, and restart becomes available after native update preparation finishes.
- **Windows installer asks before closing Abu.** When Abu is still running in the background, the installer explains that closing it will interrupt active tasks and lets you close Abu and update or cancel the update.

Full Changelog: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.61.0...v0.62.0

## v0.61.1 · 2026-11-01

**Root cause**: macOS updates could wait indefinitely for background processes to close, and the restart action could become available before native update verification finished.

**Fix**:
- Show update verification and restart preparation states while the app is working.
- Limit the background-process shutdown wait to 10 seconds and offer a clear error with a retry when preparation fails.
- Wait for native update preparation before enabling restart, and preserve the prepared update when retrying.

Full Changelog: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.61.0...v0.61.1

## v0.61.0 · 2026-10-31

### Features

- **Continue a conversation in a new branch.** Choose the branch icon on an assistant reply to start an independent chat with the history through that reply. The branch keeps its attachments and can continue after the original chat is deleted. Select “Continue from chat” to return to the original reply.
- **Branch from interrupted and completed work.** Stopped, failed, tool-only and older replies can be used as starting points. A running reply becomes available after it finishes or is stopped.

### Fixes

- **Images remain available in branched chats.** Saved tool-result images are preserved when conversation history is saved again and when a branch is branched again.
- **Branch creation handles slower startup.** The app allows up to 30 seconds for the native helper to start and offers a retry if creation cannot finish.

Full Changelog: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.60.2...v0.61.0

## v0.60.2 · 2026-10-29

### Improvements

- **Choose where Abu is installed on Windows.** First-time installation offers a directory picker; updates keep the registered installation directory.
- **Recover from a failed Windows update.** Updates prepare and validate the application before replacing the installation. If an update fails, the installer offers details and retry; continuing with the previous version is available after recovery succeeds.

### Fixes

- **Scroll through providers and models in settings.** The dialog's scroll lock now recognizes lists opened inside it through a portal. Both lists can scroll to their last choice, and closing a list returns focus to its control.

Full Changelog: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.60.1...v0.60.2

## v0.60.1 · 2026-10-28

### ✨ Improvements

- **The sidebar is easier to read.** Main navigation, project names and task names use 14px text and 30px rows, including the task rename field. The note below the message field reminds you that content is AI-generated and important information should be checked.
- **The macOS installer has an Abu background.** The installation window shows the Abu name, installation instructions and a drag arrow, with standard and Retina artwork.

### 🐛 Fixes

- **Multiple Mermaid diagrams render reliably in one reply**: Each diagram cleans up its own temporary elements, preserving other diagrams that are still rendering and their expand controls.
- **Windows screenshots can include Abu**: On systems that support capture-session window exclusion, ordinary screenshot tools can capture the Abu window while Computer Use excludes it from its own captures. Systems without that capability retain window capture protection.
- **New conversations remember your last model choice.** A model selected in a conversation becomes the choice for new conversations and survives a restart; existing conversations keep their own models. Model settings, computer-control capability checks, diagnostics and task settings use the corresponding conversation's model. The pet window shares settings with the main window, which owns saving them.
- **Image capability declarations match the model.** `deepseek-flash` and its official aliases are recognized as image-capable, while Llama 3.2 text models and Vision models are distinguished correctly. Existing saved declarations for these models are updated once; changes you make afterwards are preserved.
- **Enlarged diagrams open at a readable size.** Diagram previews have bounded windows below the native title area, explicit image dimensions and controls for zoom, actual size and fit to window. Large diagrams can be scrolled and dragged, and the toolbar remains visible.
- **Settings headings and actions stay visible while scrolling.** The title, section actions and close button remain above the form. Profile editing is available beside your identity on hover or keyboard focus. The image-generation add action sits beside its title, and service status labels wrap onto their own row in narrow windows.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.60.0...v0.60.1

## v0.60.0 · 2026-10-24

### ✨ Features

- **A new look across the whole app; every entry keeps its name and its place.** Abu now uses a black, white and grey palette, and colour is kept for status. On macOS and on Windows 11 22H2 or later the bottom of the window is a translucent desk, and the content sits above it on cards with rounded corners. Dialogs appear one at a time. Notifications show at the top of the window, at most 3 at once. Every button, menu and dialog can be used from the keyboard alone.
- **Apps (Labs): Abu set up for one line of work, added from a market or made in a conversation.** Turn on Apps under Settings → Labs; it is off by default. While it is off there is no app switcher and none of the apps you added, conversations started in an app read as ordinary ones, and everything is kept for when you turn it back on; apps an enterprise provides stay visible either way. An app has its own home page — modes and scenes, 3–6 ready-to-send sample prompts per scene, and an expert team, expert or skill named to handle each scene — an app-level prompt that every conversation started inside it carries (captured at creation, so a later update or removal never rewrites an existing conversation), and optionally its own web pages: New Task, Experts, Extensions and Automation stay in the sidebar in every app, the app's pages come after them and open in the main area (kept to the origins the app declares; other links open in the system browser; no access to your identity, conversations or files). The app switcher sits beside Abu's name at the top of the sidebar (reading Discover apps in the general shell) and lists General, Recent and My apps, plus See more and Create app. See more opens the app market, where each app shows the teams, experts and skills it uses. Use adds it: when the app needs plugins this computer lacks, a review screen lists them under Installed along with it, with what they bring, and an app with web pages lists This app opens these websites inside Abu; confirming adds the plugins and the app together and opens the home page, cancelling writes nothing. Apps stay apart from plugins: an app only references built-in, plugin-provided or your own experts, teams and skills and installs nothing itself, and Remove in the switcher takes only the app. After you uninstall a plugin an app uses, opening an affected scene offers to install it again; after you delete one of your own experts or teams an app uses, the scene card says it is no longer available; and uninstalling or deleting shows Used by the app … first. The app market and the plugin market share one list of markets: Add market takes a folder or an `https://` address (a GitHub repository, a zip or a git repository), fetched in the main process, fetched again when opened more than an hour later, and kept as last fetched when that fails. A failed add says This address needs a login, There is no market at this address, or A market with this name already exists. A newer version of an added app shows Update, an app that needs a newer Abu shows Update Abu first, and Add from folder lets developers preview their own app. E-commerce Ops ships in the official market: five modes (launches, campaigns, store diagnosis, customer service, inventory and supply chain), with its companion plugin, installed alongside it, bringing 9 e-commerce experts, 5 expert teams and four skills (listing check, detail page structure, main image rules, campaign review), and sidebar entries for JuShuiTan, Linkmore, Qianniu, Doudian, the Pinduoduo seller center, JD Jingmai and Xiaohongshu Qianfan. Plugins can now also ship expert teams (`teams/<id>.json`, referencing the package's own experts or Abu's built-in ones); they appear with the plugin's experts under Market on the Experts page, and a plugin's skills under Market on the Skills page, tagged "From a plugin", read-only, and go away with the plugin; Mine holds only the experts, teams and skills you made, and every skill keeps its switch on its own card, on Market too; a plugin's experts can give their English display name and text in the frontmatter `i18n` map. The Experts page opens on This app inside an app and can widen to All. A conversation started in an app keeps the app's mark in its title and in the conversation list and still opens after the app is removed, where Add it brings the app back so you can continue; the switcher remembers the app across restarts. Create app opens a creation conversation where Abu (the built-in `abu-app-builder` skill) asks who the app is for, which scenes it offers and who handles each, uses your existing experts and teams first and creates new ones only when needed, then shows an App preview in the conversation — the home, who handles each scene, and the experts and teams to be created. Confirm makes those experts and teams your own and puts the app in the switcher; Modify lets you say what to change. Removing an app you made warns that it cannot be added back. An app is `.abu-app/app.json`, and a market's `marketplace.json` lists apps under `apps`; apps and plugins with `teams/` declare `minAbuVersion`, and an older Abu marks them as needing an upgrade. `npm run market:check` (also a CI step) validates the official market's plugins and apps with the same rules as adding and installing, including that every plugin reference names something the plugin ships. The developer specs are `docs/app-spec.md` and `docs/plugin-spec.md`; `examples/plugin-market/` holds a plugin with a team, a skill and a connector, and an app that uses it with a web page.
- **Goal mode: give Abu an objective and it keeps working until it is done.** Type `/goal <objective>`, or ask in plain words to keep going until everything is finished, and the conversation gets a goal: after each run Abu starts the next round on its own, without you saying continue. Each automatic round opens with a Continuing the goal line and its time. A bar above the input shows Ongoing goal, Paused goal or Blocked goal with the objective and the time worked, and offers Pause goal, Resume goal, Edit goal and Clear goal. A message you send while a goal is working is answered first, then the goal continues; saying keep going resumes a paused goal. Abu marks the goal complete only with evidence of what it checked, writes a closing note, and the bar goes away. It stops and waits for you when 2 rounds in a row make no progress, after a long stretch of automatic work, or after 200 expert hand-offs in a team conversation, and it can report itself blocked only after 3 rounds; a notification says Goal blocked: …. Stop, a restart or a failed run pauses the goal — a failed run is first retried after 1, 5 and 15 minutes, except errors that would fail the same way again — and nothing starts by itself after a restart. While a goal is working, the task-complete notification of each round stays quiet. `/goal`, `/goal pause`, `/goal resume`, `/goal edit <objective>` and `/goal clear` are handled by the app without calling the model, also while a run is in progress, and `/goal <new objective>` over an unfinished goal asks before replacing it. Goal mode is not available in scheduled-task, trigger, IM channel or read-only conversations.
- **Abu follows your computer's accessibility settings.** When the system asks for increased contrast, text and lines get stronger, in light and in dark. With reduced transparency the bottom of the window turns solid. With reduced motion, menus and dialogs appear in place, without sliding or growing. Abu picks the three settings up from the system and follows a change while it is running.
- **The task you last sent a message in comes first.** The sidebar's Tasks list and each project's task list follow your last message. Replies, tool steps and status changes keep each task in place, and the order survives a restart. The search window's recent tasks and name matches use this order.
- **A deleted task can be brought back for 5 seconds.** After you delete a task from the Tasks list, a notice at the top of the window says Conversation deleted and offers Undo for 5 seconds.
- **An account without a picture shows a grey avatar.** The initial at the bottom of the sidebar, and the placeholder in Edit profile, now sit on neutral grey like the rest of the interface; the green circle is gone. A picture you chose is unchanged.
- **The teams, apps and skills that ship with Abu read in English when the interface is in English.** The 6 built-in expert teams (name, description, greeting, areas of expertise, sample prompts), the 3 apps of the official market (name and descriptions) and all 31 built-in skills (the one-line description on the Skills page and in the `/` list) now follow the interface language. In Chinese, the 18 skills whose card showed a long English paragraph written for the model now show one short Chinese line. An app file can give `displayName`, `shortDescription` and `longDescription` per language, a market entry its `description` too, and a skill file can carry a `display-description` per language for the interface; files that give one plain string work as before.
- **See what Abu changed in your files, on each step and under each reply.** A step in which Abu wrote, edited or deleted a file shows `+N −M` beside a file name you can click; the count opens the comparison under the step, the first 5 and the last 4 lines with Show all N lines for the rest. Under the reply, a card titled Edited N files lists every file the turn changed, with its line counts; a file changed by a command (a Word, Excel or PowerPoint file made by a script, for example) is listed as New, Modified or Deleted. A turn that changed one file shows a one-line card with its name, and a turn that changed nothing shows no card. A click on the card opens a Changes tab in the right panel: the list of files on one side and the before and after of the selected file on the other, Side by side or Unified, with Open file for the file itself. A turn you stopped lists what had changed up to that point, and the steps, cards and comparisons are still there after a restart. A turn that changed more than 500 files lists the first 500 and says how many more there are; a single write that adds and removes more than 1000 lines together is listed as Modified without a comparison. An expert's own steps carry no line counts; what the expert changed is on the turn's card. When the saved record of one turn is damaged, only that turn's comparison is lost, and the other cards of the conversation stay.
- **Undo what Abu changed in a turn, and put it back.** The Edited N files card has an Undo button when the turn changed files with Abu's file tools. It asks first, with a list of every file and what happens to it: a changed file gets its content from before the turn, a file the turn created goes to the system trash, and a file the turn deleted is written back to its place. Files that will not be restored are listed apart, each with its reason: changed by a command, changed again after the turn, larger than 2 MB, its folder is gone, or Abu has no write authorization there now. A file you changed after the turn is never overwritten. Afterwards the card reads Undid the changes to N files and marks the files that did not go back, the Changes tab says the turn's changes are undone, and the conversation stays as it is. Put changes back on that card returns the files to how they were before the undo, after a question of the same kind. Both buttons wait while Abu is working in the conversation, and both work after a restart. The content from before a turn is kept for files up to 2 MB, up to 200 MB per conversation; the oldest turns lose their Undo first, and an undone turn among them still reads as undone. Each file is written back whole, so a file stays as it was when Abu quits in the middle, and a file you made read-only is left as it is. A turn whose saved undo record is damaged keeps its card, without Undo.
- **Redo a turn with its files restored.** Regenerate, Save & Resend after Edit, Retry and Send again ask first when the turns being redone changed files with Abu's file tools, each with its own title and button: Regenerate this turn? with Regenerate, Send again with your changes? with Send, Retry this turn? with Retry, and Resend this turn? with Resend. The question offers Also restore files to how they were before this turn, checked every time it opens. It covers the turn you redo and every later turn deleted with it, so a file changed in several of them goes back to how it was before the turn you redo. Under it the question lists every file and what happens to it (Restore the content from before the change, Move to the Trash, Restore to its original location), lists the files that Will not be restored apart, each with its reason, and says Files changed by commands are not restored and Restored files cannot be put back. A file whose changes were already undone is not listed and is left as it is. Unchecked, the files stay as they are and the turn is redone as before; Cancel and Escape leave the files and the conversation as they are. When a file cannot be restored, the redo stops: the conversation stays as it is, a notice at the top of the window says N restored, M not restored, the turn's card reads Undid the changes to N files and marks that file Not restored, and after Save & Resend your edited text stays in the box. A turn with no files to restore, or whose undo record was cleared, is redone as before.
- **File names in a reply open the file.** A file name or a path in Abu's reply that matches a file the turn wrote or handed over is a link that opens the file in the side preview, at the line the path names when it names one. File cards show the one-line note Abu wrote for the file and offer Show in File Manager; more than 4 files show the first 4 with All N files and Collapse.
- **The side preview shows more spreadsheet files and says why a file cannot be shown.** `tsv` files open as a table, as do `xlsm`, `xlsb`, `ods` and `fods`. A PDF, Excel or Word file locked with a password says This file is password-protected and cannot be previewed. A file type the preview does not show offers Open in default app.
- **Math in replies is typeset.** `$…$`, `$$…$$`, `\(…\)`, `\[…\]` and ```` ```math ```` blocks render as formulas (KaTeX, loaded with the first formula). Prices stay as text: a pair of `$` is a formula only when the opening `$` is followed by a non-space, the closing `$` is preceded by a non-space and not followed by a digit, and the span holds balanced braces, no backtick and no line break, so "$5 and $10" reads as written. TeX that does not parse shows as its source in grey, and a display formula still being written shows as source until its closing delimiter arrives.
- **Code in every Prism language is highlighted.** All 297 languages Prism knows are coloured; a language's grammar loads the first time a code block uses it, so the app does not load any slower. Common spellings such as `c++`, `golang`, `yml`, `dockerfile` and `ps1` are recognised.
- **Long replies stay smooth while they stream.** A reply that is still arriving is rendered block by block and only its last two blocks are parsed again, so an update costs the same at the end of a long answer as at its start (near the end of a 35 KB reply an update took 379 ms and now takes 13 ms). A code block you expand while it streams stays expanded when it finishes.
- **See all of a step's result.** A step's Result, Error or expert Summary used to show its first 1000 characters while the turn ran and its first 500 after it ended, with no way to see the rest. It now shows the whole result Abu read: past nine lines, the first 5 and the last 4 with Show all N lines between them; a long single line, its first 700 and last 300 characters with Show all N characters. Where Abu read only the start and end of a long output, the gap says how many lines or characters it did not read; a command output cut at 2 MB says the rest wasn't kept, and a step the conversation record had no room for (its end, or its images past 8 per reply) says part of it wasn't saved. It works while the turn runs, after it ends, after a restart and in older conversations; a step whose whole result the conversation does not hold says so. An expert's own steps show as before.
- **Model settings show supported and current context lengths.** The existing context field keeps both values visible, marks estimates and defaults, and offers a 1M shortcut. Leaving it blank uses up to 200K, within the model's supported length. Clearing a saved value restores this default, including for older provider configurations, while other models keep their settings.
- **Long tasks organize earlier steps and continue working.** Before each model request, Abu checks the available input budget and summarizes earlier steps at 90%, keeping recent steps and the user's messages available. The work process shows Organizing earlier content, Earlier content organized, or a failure message at the step where it happens. Completed summaries can be opened and copied, including after a restart; their expanded state survives closing and reopening the work process. `/compact` adds a manual summary between runs. Stopping a summary keeps the conversation as it was. Tool results above 12,500 tokens keep their beginning, end and a path to the complete text, so later steps can read the relevant part. The context meter uses the provider's reported input count plus subsequent content, and repeated-tool detection includes image contents so changing screenshots remain distinct.
- **See and stop the background commands Abu started.** When Abu starts a command in the background, such as a dev server or a file watcher, its step reads Run … in background and the conversation header shows N background commands running (N background commands once none is running; nothing while the conversation has none). It opens a list with the running commands on top and the finished ones under Finished N with Clear; each row shows the command, its status (Running, Stopping, Completed, Failed · exit N, Stopped) and how long it has run. Opening a row shows the command's output and keeps adding to it while the command runs, with Copy; the last 1 MB is kept, and Earlier output dropped marks the cut. The stop button turns into Confirm stop and stops the command and every process it started on the second press. Abu can read that output and stop the command itself, in steps that read Read background command output … and Stop background command …. A conversation shows only its own background commands. Quitting Abu, and the Quit / Minimize to Tray question when you close the window, say how many background commands are still running and will stop; deleting a conversation with running commands asks first, and Undo brings back only the conversation. Background commands are not listed again after a restart.
- **An organization account signs in through the browser (enterprise edition).** Opening the bottom of the sidebar now offers signing in to an organization account: it opens your system browser for the authorization and returns to Abu on its own, with no device code to copy across; the device code stays as the fallback for when the browser cannot return. Once you are bound, the menu carries your name, email and organization, the Account page in Settings shows the same, and signing out reads as leaving the organization account. Beside it the app keeps saying that local models and your own API key work without signing in at all.
- **Each tool step opens its own view.** In the work process, a click on a step that runs a command, reads a file, searches, finds files, lists a folder, reads a web page or searches the web opens a view made for that step: the command with its output and its error output; the lines read, with their line numbers; the search matches grouped by file; the files found or the folder's entries; the page's status and its text; the search results as links. A command that exits with a non-zero code shows the code on its step row and its view says Command ended: …; a page that answers with a status outside 2xx shows the status on its row. The steps of a turn you stopped read Stopped. The work process lists every step of the turn in a list at most 240px tall that scrolls by itself and follows each new step.
- **The work process header says what kind of work is going on; the step rows say what exactly.** While a turn runs, the header names the kind of the latest running step: Thinking, Reading file, Modifying file, Creating file, Running command, Searching, Using skill, Delegating, Presenting files or Calling tool. While Abu waits for your answer to its question it reads Waiting for answer, with no spinner. Once the turn ends, the header counts the work by kind, skills included, for example Used skill, Read 2 files, Executed command; a turn that only thought reads Thought for N seconds, or Finished thinking for an older conversation that did not save the time. The header no longer repeats the words of a step row. The thinking row is always called Thinking Process and opens its text with a click on the row once the thinking is done; the separate toggle under it and the Running... row at the end of the list are gone.
- **Expert teams can be searched too.** The teams tab had no search box; only the experts tab did. Both have one now, and the team list filters by name, description and areas of expertise, with a line saying no team was found when nothing matches.
- **Always allow scripts on a site.** When Abu asks to run a script on a page, the confirmation now offers Always allow scripts on this site, the standing grant browsing and uploading already had. It appears on an ordinary site whose address is known, and never on a high-risk one. The grant covers that site's scripts alone: a site you allowed for browsing still asks before a script runs there. The confirmation now says what a script can do — read the page and act on it as you — in place of the note that no standing grant existed.
- **Voice input in the message box, recognized on this computer.** The message box has a microphone button: speak, and the text is inserted where the cursor is, without sending. Mandarin, English, Cantonese, Japanese and Korean are recognized, and so is speech that mixes Chinese and English. The recognition model is downloaded the first time you use it, about 230 MB; Settings → Voice lets you choose the download source, follow the progress, cancel or delete it. The sound is processed in memory only, never saved and never uploaded. If you edit the draft while your speech is being recognized, the result is not inserted on its own; you choose to insert or discard it.
- **The task summary brings progress and files together.** Progress, Changed files and All files each fold from their title row and keep their contents when opened again. All files shows the workspace folder and its file tree; its folder menu refreshes the list, opens the file manager, creates folders, adds files and changes the workspace, asking for access when needed. A file opens in a preview tab of its own, and expanded folders keep their state. The sidebar keeps its conversations and projects. Project instructions and project memory open from Project settings.
- **The task summary lists every file the conversation changed.** Each file the conversation created, modified or deleted appears once, marked as such, the most recently changed first; files that were only read are not listed. A row opens the file; its menu shows the changes of a chosen turn, lists the versions this conversation left and restores one after asking you, or shows the file in the file manager.
- **Abu adapts its requests, its prompt and its editing tool to each model.** Every model has a profile that records what requests it accepts, which editing tool it should use, and what working rules its prompt adds. GPT models edit files with `apply_patch`, which can change several files at once and writes nothing unless every change fits; the DeepSeek, Kimi and Claude families each get their own additional working rules. When an API refuses a request because of one parameter (a model that does not support the thinking parameter, for example), Abu drops that parameter and sends the request once more, and later requests to the same model leave it out, with no setting for you to change. For some models, a tool argument written with the wrong type (a number written as a string, for example) is corrected before the tool runs. Claude's extended thinking is passed back with its signature, unchanged, between tool calls.
- **On Windows, Abu can operate the applications you authorize.** With Operate the computer turned on under Settings → Capabilities, Abu can observe a window, click, type, drag, launch an application and report what it did. While it works, a border runs around the screen and a strip at the bottom shows the phase and the step count, with pause and resume; Esc stops it at any time, and a report with a screenshot of every step follows the run. A conversation asks for approval the first time, each application can be allowed once, always, or refused, and remembered approvals can be revoked under Settings → Security; sending, publishing, deleting, overwriting, installing, buying and changing a password are confirmed once more before they happen. This capability is off by default.
- **The model you pick in a conversation stays with that conversation.** Picking a model while a conversation is open changes that conversation and nothing else; the default for new conversations changes only when you pick one on the new-task page, where no conversation is open. Every conversation records the model it was created with, so an empty conversation no longer changes under you after you pick a model somewhere else. Everything that describes a conversation follows it too: the context ring sizes its window from that conversation's model, and a manual compaction resolves the model, provider and key exactly the way a turn does. An expert or a team member handed work inside a conversation runs on that conversation's model instead of the global default.
- **A conversation keeps its own permission mode across restarts.** The mode you set for a conversation lived only in memory, so after a restart — or once the conversation was pushed out of memory, which happens past five open conversations — it fell back to the global default: a conversation you had set to ask for approval could come back fully autonomous, or the other way round. The mode now travels with the conversation. A conversation file you import cannot bring a mode of its own.
- **Your organization's models sit beside your own, and your own are one click away when the organization's service is unreachable (enterprise edition).** After you sign in to an organization, the models it provides appear as their own provider card in Settings and as their own group in the model picker, next to the providers you configured yourself, and every call is routed by the provider its conversation is on. The card says whether it is connected and how many models it carries, and a resync button pulls the list again — what you want right after an administrator adds or withdraws one. While the organization's service cannot be reached, a line above the message box says so and offers to switch to one of your own models (inside a conversation it changes that conversation only); it clears itself once the service answers again. A model the organization has withdrawn is refused before anything is sent, with the picker opened for you, instead of being sent and turned down by the gateway.
- **Once bound to an organization, the market shows what the organization provides (enterprise edition).** On the plugins, skills, connectors, experts and expert teams pages, the market lists the catalog the organization's console configures, and the mine shelf holds what you created or installed yourself. The organization's catalog is maintained by its administrators, so the shelf that shows it has no create button. When the organization provides an expert with the same name as one that ships with Abu, the built-in one gives way to the organization's.

### 🐛 Fixes

- **An approved upload on Windows sends the file that was approved.** A Windows file id is 64 bits wide and passes 2^53 once a volume has reused enough records — 62 of the 7621 files in one Windows install directory, and routinely in `%TEMP%`. Such an id was dropped as unusable at two points on its way from the confirmation to the upload, leaving size and modification time as the only check, so a different file of the same size moved over the approved path with that time copied was sent. Two ids a rounding step apart also read as the same file. The id now travels as an exact decimal string with the volume serial number beside it, both senders read it back from the same file handle they upload from, and a file that no longer matches is refused.
- **The window's close button always opens the close dialog, and a conversation is deleted only after its background commands have stopped.** The count of running background commands in the close dialog now comes from the main process with the close request; the window used to read it separately, and the close button did nothing when that read failed. Deleting a conversation stops its background commands first and deletes the conversation once they have stopped; when they cannot be counted or stopped, the conversation stays and a notice says Couldn't delete this conversation. Try again. Opening the background commands list reads the latest state; when that read fails, the top of the list says Couldn't load the latest status with Retry, and the last list stays below it.
- **Replies remain available after stopping and immediately quitting.** Abu now waits for the reply to stop and for conversation changes to finish saving before closing. After five seconds, you can keep waiting or choose Quit anyway; a save failure offers Retry, Cancel quit and Quit anyway. Reopening the conversation preserves the displayed reply and its stopped state so you can continue the task.
- **Search finds Abu's latest reply as soon as the turn ends.** A word from the reply Abu had just given used to find nothing, and started to match only after one more turn in that conversation, a rename, or a restart. The search index was updated at the end of a turn before the reply had been saved to the conversation's file, so it stopped at your own message. The index is now updated after the reply is saved.
- **Red-worded buttons and menu items stay readable under the pointer in dark windows.** The red words of a button such as Archive Project or Discard, and of a menu item such as Delete, used to fade against the grey behind them while the pointer was over them or pressing a button, most of all in a dark dialog or menu. A button now turns a soft red under the pointer and a stronger red while pressed, a menu item is highlighted in the same soft red, and the words stay clear in light and in dark, with increased contrast as well.
- **A file card no longer shows a file that is gone.** The cards under a reply used to be worked out from every file the turn touched, so a draft Abu deleted, a file it renamed and a helper script it wrote all got one. A card is now checked against the disk before it shows: it leaves when its file is moved or deleted, and returns when the file is back, after a restart as well.
- **The side preview follows the file.** A PDF, Word, PowerPoint or Excel file open in the preview used to keep its first content after the file was rewritten, and Refresh did nothing for these four types. They now reload when the file changes; Excel keeps the sheet in view and PDF the page. A file that is missing shows File not found with its name for every type, and the preview comes back when the file does; a text, Markdown, JSON or HTML file that was deleted and put back used to stay on the error.
- **An imported conversation no longer brings a workspace with it.** A conversation file used to carry its workspace folder, permission mode, project, scheduled task, trigger, IM channel, skills and connectors into this computer, so Abu could read that folder without being asked. An imported conversation now starts with no workspace, and you choose the folder yourself. Restoring a conversation you just deleted keeps its workspace as before.
- **A workspace grant covers the folder that was granted.** A folder path written with a trailing `/.` or with a `..` segment used to be stored as written and then read as its parent. Paths are now brought to one form before they are stored, and a grant that names the file system root or holds a `..` segment is not stored.
- **A shared conversation carries only the files of the messages in it.** After Edit and resend or Retry, files made by the turns that were replaced used to be exported with the conversation. The export now holds the files its messages refer to, and the count and size in the export window say the same.
- **An exported conversation has its keys and home paths replaced wherever they are.** The export window says the other person sees no API key and no local absolute path, yet only a few named places were checked, and the rest went into the file as written: the Result shown when a step is expanded, plan items, the text of a tool result, what you typed when answering Abu's question, and more. Text over 100 000 characters was not checked either, such as a key in a long file Abu wrote. The whole message is now checked, at any length; where a step kept only its beginning, the text the cut ended in is dropped, so no half of a key or of a path is left; image and PDF data stay as they are.
- **Retry on a failed step asks your question once.** Retry in the step block of a failed step used to keep your question in the conversation and send it again, so it showed twice and the model received it twice; a turn sent to an expert with `@` or to a skill with `/` was retried without that expert or skill. The retry now runs the turn again from your question, with the same expert or skill and the same images.
- **The kept copy of a missing file opens read-only.** When a file was gone from its place, the Files list of the right panel and the file cards of older conversations opened the copy Abu keeps, and an edit there was saved into that copy, which looks like the original and can be overwritten later. Such a preview is now read-only and says so above the content: The original file is gone. This is the copy Abu kept. A file at its own place is edited as before.
- **A shared conversation carries every file Abu kept, and a kept copy opens as soon as its file is gone.** Abu keeps a copy of the files it writes, and two parts of Abu wrote the list of those copies, each over the other's entries. A second export in the same session left out the files kept after the first one, and a file moved or deleted after Abu wrote it showed as missing in the Files list of the right panel until a restart, and for good when its entry had been overwritten. Entries are now added to the list one line at a time, and each part reads what the other added.
- **Search finds the conversations inside projects.** The search window used to list only the conversations outside every project, so a conversation in a project was found neither by its title nor by its content, and a user who keeps their work in projects found almost nothing. Conversations of projects are now among the recent ones and the results, with the project's name under the title; typing a project's name lists every conversation of that project; and opening a result expands the project in the sidebar and scrolls to its row. Content matches are listed up to 50, and the list then ends with There are more results. Try a more specific search. The runs of scheduled tasks and triggers, and the conversations of archived projects, stay out of the search.
- **The hand-off allowance and the failure count belong to one team task.** They used to be counted per leader run, and every Allow on the confirmation strip starts a new run, so both counts went back to zero with each approval: one user re-dispatched the same failing step 17 times without ever reaching a limit. Every tool call of a task now carries that task's mark, the hand-off bounds count by it, and the previous task's record retires when the next task starts. When a member or the whole task is stopped, the leader used to get the refusal while the user saw nothing to act on; the confirmation strip now shows which member stopped, after how many failures and the last reason, and offers that member or that task another go.
- **A member of a batch shows its own status and can be stopped on its own.** When a batch hands work to several experts at once, opening one of them from the team tab or the member bar showed the status of the whole batch: a member that had already stopped kept spinning with a Stop button until the batch itself ended. The member's tab now reads that member's own record for its progress and its Stop button, the leader's status stays steady, and a member's status is announced once.
- **An expert that only writes text counts as dispatched.** For work that needs no tool at all — every expert introducing itself, for one — the member bar read Standing by, nothing dispatched yet, and still did after a restart. A hand-off is now recorded on the dispatching call itself, so the count matches what was sent and survives a restart; the hand-offs of a turn that never finished, because the app was closed or crashed, read as interrupted.
- **A long conversation no longer ends a turn with no answer.** Every turn used to send the whole conversation — tool output twice over — across an 8 MB internal channel, then send it again to start the run. Past that limit the call was refused, the refusal was read as a network hiccup, the turn quietly ran somewhere that could not reach the model either, and you were left with a finished turn and no reply; compacting did not help, because the amount being sent never shrank. A turn now names a position in the conversation's own log instead of carrying it: measured over 20 turns of 10,000 Chinese characters each, what a turn sends stayed at about 214 KB while the conversation itself grew from 151 KB to 3.00 MB. Large tool results and writes have their own 128 MiB channel, and anything still too large ends as a visible failure under your message — offering a new conversation that carries your text and workspace over — instead of silence. A turn is never resent on its own, and a conversation whose log cannot be read says so with Retry rather than answering from a half-read history.
- **An image from an earlier turn survives a restart.** After the app was restarted, an image you had attached earlier reached the model as a note saying it could not be loaded; it is now read from disk and reaches the model as the image. A picture that was scaled down before sending now also tells the model that it was scaled.
- **A conversation whose model is gone says so instead of sending anyway.** With each conversation remembering its own model, a provider you delete or switch off left its conversations in a bad state: switched off, the message was still sent to it and answered; deleted, the turn span for one to two minutes and ended in a failed fetch — the request had gone to OpenAI's public address, which the OpenAI-compatible adapter falls back to when it has no address of its own. Such a conversation is now stopped before anything leaves the app, naming the model it can no longer use. Nothing is switched to another model and no endpoint is contacted.
- **Memory extraction, command review and skill evaluation run on the conversation's own model.** These three used the default model for new conversations, so a conversation bound to one provider could have its transcript or a command it ran sent to a provider it was never set to. They now use the model and credential of the conversation that triggered them. Calls with no conversation behind them — scheduled tasks and IM — are unchanged.
- **Memory extraction no longer sees text you removed.** The background process folded a conversation's log with a reader of its own, and that reader had drifted from the app's: it ignored the marks for a message cut by edit-and-resend, for a deleted message and for a dropped turn, moved an edited message to the end, and skipped the in-flight snapshot. Text you had cut with edit-and-resend could therefore still reach the transcript memory extraction reads. Every tier now folds the log with the same reader.
- **A team member's tool calls are recorded even when the member starts first.** In a batch, a member could run before the hand-off step it belongs under had appeared, and its tool calls were dropped with nowhere to attach; after a restart the member's panel said it had called no tool and that its content was unverified. Single hand-offs already held such calls until the step arrived; batches now use the same recorder.
- **A relative file path is refused instead of being resolved against the app's own folder.** A path with no folder to anchor it was joined to the working directory of the app's privileged process before the allowed-folder checks ran — the repository folder during development, the root of the disk in an installed app — while the window side treated the same path as sitting at the root, so the two disagreed about which file was meant. Both sides now refuse a path that is not absolute and say so, and the model corrects itself on the next turn. A path anchored to a folder the caller names is unchanged.
- **A task that is accepted and then never starts is released.** When the acknowledgement for a task was lost, the task stayed in the background process for as long as the app ran, holding its whole conversation — often several megabytes. Such a task is now dropped 10 minutes after it was accepted; a running one is never dropped for age.
- **Usage is actually recorded.** Usage was recorded by a module that the sidecar build replaces with a throwing stand-in, and its only call site swallowed the rejection — with the sidecar running, almost nothing reached the figures. Days were bucketed by the UTC calendar, so the day you saw was not the day you had; the Claude adapter's done event replaced the whole usage object and dropped the cache fields; and a failed write left neither a count nor a word about it. Recording now happens at the provider boundary, where every request that actually goes out is given its own identity and counts as its own request — a retry inside the SDK and a retry after a token limit included — and every attempt is written to a main-process ledger where writing the same attempt twice still leaves one row. The usage page and the usage mark on a conversation read that ledger by your local calendar day, and say how many requests could not be recorded and how many returned no usage. After the upgrade the figures start from this new ledger; earlier records are incomplete and are not merged in.
- **The plugin market drops its category dropdown.** The market fits on one screen, so filtering by category only made it shorter; search still matches an entry's category. The unused customize panel and its eight strings go with it.
- **The divider between the chat and a web page in the right panel can be dragged at any height.** With a browser tab open, the divider used to respond only beside the tab strip and the address bar, the top 69 px; below them a press did nothing, and a press in the gap between the two cards moved the window. The web page is drawn by a native view that sits above the rest of the window and takes every press over its area, and it started at the panel's left edge, right over the 5 px divider. The divider now covers the 4 px gap and the panel's edge, no longer moves the window, and the web page starts where the divider ends.
- **Switching conversations no longer flashes the message area.** Opening another conversation from the sidebar left the message area empty for 55–165 ms, and the view then moved for a few more frames. The list was created again for every conversation and placed at the newest message in a way that first draws nothing and waits 4 frames before scrolling. The list now works out its first rows at the newest message and scrolls there before the first frame is painted, so the old conversation gives way to the new one in one frame. A search hit in another conversation opens on the hit's turn; a running conversation shows its live step list without replaying its opening animation; file and image cards have their final size when a conversation opens again, instead of pushing the messages up a moment later; and Scroll to bottom reaches the newest message instead of stopping part of the way. The first time after launch that you open a conversation with a chart or web preview, the frame where the chart is drawn and its turn grows stays on the newest message, with no empty frame and no slide down after it; opening or closing the work-process fold at the bottom no longer leaves an empty strip for a frame. The last message group sat in a wrapper that animates height changes: the list took the new, taller height and scrolled to its end, and the wrapper then held the group back at its old height to animate it, so that frame showed nothing at the bottom. Only opening or closing the work-process fold animates now, with the old height held before the frame is laid out; content that arrives late, such as a chart, grows at once, and the list keeps the view at the bottom in the same frame.
- **The first time after launch that you open a conversation, its newest content no longer moves up.** Every launch, the first opening of a conversation pushed the text of its latest turn up a step a frame or two after it appeared: the file cards waited for a disk check, the "Edited N files" card for its record, image cards showed at a default size until the image's size was known, a web preview opened at 60 pixels and grew once it had drawn, and a chart had no height until it was drawn. All of that arrived after the first frame while the view kept the bottom, so what you were reading was pushed up. Abu now remembers these across launches — the size of an image, the height a web preview's or a chart's whole block was drawn at, which presented files were on disk — and paints the final shape in the first frame, including the box shown while a chart's or web preview's component is still loading. The "Edited N files" card takes its content from the conversation's changes index, which is read together with the conversation and now carries each file's line counts, so no turn record is read when a conversation opens. A web preview that opens at its remembered height holds a smaller height its page reports before its scripts have drawn: a larger one replaces it at once, and a smaller one is applied after 600 ms when none comes.
- **While a reply runs, the thinking line is no longer pushed down bit by bit.** When the first step appeared, the "Working" line above it grew from nothing to its full height over 200 ms and pushed the thinking line down a little every frame. It now appears at its full height, so the line below moves once; for a reader at the bottom the list takes up the new row in the same frame, and the bottom does not jump.
- **Expert and team cards keep their titles readable.** The tag on an expert or team a plugin brought read "From plugin" followed by the plugin's name, and a long name cut the card's title short. The tag now reads "From a plugin"; the plugin's name is in the tag's hover text and in the detail. The app switcher's "App development docs" is now "Development docs".
- **No thick line under each reasoning row, and steps that open show it.** A folded reasoning panel was squeezed to zero height but kept its top and bottom borders on screen, which drew a thick line under every reasoning row; a folded panel is now hidden whole. Steps that open something (reasoning, and commands, file reads and pages with a result to show) carry an arrow after their title, pointing right while folded and down while open, and a click anywhere on the line opens them.
- **No grey block behind the preview toolbar.** The toolbar that appears over a web or chart preview used the floating shadow of a menu, and the preview's edges cut it into a square grey block; it now has a thin border and an opaque background.
- **No large empty space under a chart card.** When a chart card's content got shorter, the card stayed as tall as before: content 1,409 px tall could sit in a 3,640 px card. The card sized itself from a height its content reported, and that height was never smaller than the card already was, so a card could grow but never shrink, and reopening the conversation kept the oversized height. The card's height now always equals its content's, growing and shrinking with it.

### ⚠️ Behavior change

- **File cards under a reply are the files Abu hands over.** Abu names the files it delivers at the end of a turn, and those get cards; files it only wrote along the way are reached from their name in the reply and from the right panel. Generated and edited images count as delivered. Conversations from before this update keep the cards they had.
- **A file the system would run is not opened from Abu.** For a file whose default action is to run, install or mount (a script, an installer, a disk image, a file with no extension), the file card and the preview toolbar offer Show in File Manager and no open button. Documents open in their default application as before.
- **Writing over a file that cannot be read fails.** When Abu overwrites or deletes an existing file whose current text cannot be read, the step now ends with an error and the file is left as it was.
- **Abu reads a file before it rewrites the whole of it.** When Abu rewrites an existing file in full, it first has to have read the file as it is now: if you, another expert or a subagent changed the file after Abu read it, or Abu never read it, the write step ends with an error, Abu reads the file and then writes, and your changes are in what it reads. Each expert and subagent counts only its own reads. What Abu has read is kept until Abu quits, so after a restart it reads a file again before rewriting it. Edits that change part of a file are unaffected. A file changed through a command Abu runs, and an image saved under the name of an existing one, are not covered.
- **Appearance follows the system by default.** Abu now shows light or dark as your computer does, and switches with it while running, without a restart. With this update every existing appearance setting is changed to System once: an earlier version wrote Light into everyone's settings, so a setting you picked yourself cannot be told apart from that one. If your computer is set to dark, Abu opens dark the first time after the update. To keep one appearance, pick Light or Dark under Settings → Preferences → Appearance, or under Appearance in the account menu; after that Abu no longer follows the system.
- **Deleting a skill, a connector, an expert or a project asks first.** Each of these used to be removed on the first click; a question that names the item now comes first, and nothing is deleted until you confirm.
- **A task whose record cannot be read says so.** Opening it shows Couldn't read this task's record with a Retry button, where it used to look like an empty conversation. Deleting such a task asks first and says that it can't be undone.
- **The copies Abu keeps of its files have a size limit.** Abu copies a file up to 200 MB (it was 5 GB), keeps up to 1 GB of copies per conversation, and up to 5 GB across all conversations, which it checks each time it starts. Past a limit the oldest copies go first, starting with those whose file is still where it was and unchanged; the copies of files that are gone go only after those. A file whose copy was removed shows as missing once the file itself is gone. A copy whose file Abu cannot read at that moment, because of a missing permission or a disk error, is kept and still counts toward the limit. Images in tool results and the files of an imported shared conversation are always kept.
- **Approvals and questions take no click in their first half second, and a held key acts once.** A click that was already on its way when an approval or a question appeared answers nothing during the first 0.5 seconds; the keyboard works at once. Holding Enter, Space or Escape answers or closes one thing per press, so a key still down from the step before does not approve, send or close the next one.
- **No follow-up suggestions above the message field, and no unverified note on a member's card.** After a team turn, the field used to carry suggestions reading Redo step N or Ask someone for another version; they are gone, and a follow-up is simply typed. The amber note reading No tool was called, the content is unverified is gone from member cards as well: a reply in plain text is a normal way to deliver work.
- **A command that simulates keyboard or mouse input asks first.** On every platform, a command that synthesizes keyboard or mouse input, or that activates a window and clicks in it, now asks for your confirmation before it runs.

## v0.50.0 · 2026-09-16

### ✨ Features

- **Twelve ready-made experts and six ready-made expert teams ship on the Market shelf.** Seven new experts — Office documents specialist, Industry researcher, Web designer, QA engineer, Admin assistant, Finance assistant and Contract reviewer — join the existing five, and six teams (Software development, Data analysis, Content creation, Reports & presentations, Finance reconciliation, Recruiting) can be @-mentioned in a conversation right away. The finance assistant handles expense claims, invoices, reconciliation and budget sheets; the contract reviewer walks a contract clause by clause for risks and missing protections, and what it gives you is a first pass, not legal advice. Every tab under Experts and Extensions now has a Market | Mine switch: Market is what comes with Abu (an expert or skill a plugin brought appears there too; an expert's details note that uninstalling the plugin removes it), Mine is what you created or imported, and each tab remembers your last choice. Market items are used as they are — no edit, no delete — and your own items say Delete instead of Uninstall. Expert cards no longer carry an on/off switch — like team cards, they show just a name and a description; to stop Abu picking an expert for a job on its own, open that expert's details and turn off "Let Abu delegate automatically", and you can still @-mention it and put it on an expert team.
- **Abu can set up a team for you, and a team now has a profile.** Ask Abu to put a team together and it creates it with the new `save_team` tool, checking every member name against your real experts instead of guessing. A team can carry a one-line description, an intro, what it is good at and three suggested prompts; the team's detail view shows them, and creating a team can drop you straight into a conversation with it.
- **Plugins: install a bundle of skills, connectors and experts in one step, or build your own.** Toolbox in the sidebar is now Extensions, with Plugins, Skills and Connectors tabs, each split into Market and Mine. Add a plugin marketplace folder that is already on this computer (plugins packaged for Claude Code or Codex are read too); before anything installs, a review screen lists every skill, connector and expert the plugin adds and anything Abu will not use, and an installed plugin can be switched off, updated when a newer version appears, or uninstalled together with everything it brought. To make your own, click Create plugin and describe the job in a conversation — Abu writes it, Validate and preview shows exactly what will be installed, and later edits replace the installed copy only after you preview and confirm the update. A draft created by mistake can be deleted from Mine (its source folder is kept), and if the record of plugin operations becomes unreadable, the Plugins page lists where earlier versions are backed up and offers Archive and continue — nothing is deleted — instead of blocking every install, update and uninstall. Connectors that come with their own interface can now show it inside the conversation.
- **Expert Teams: a leader and a few members split one task inside one conversation.** The new Experts entry in the sidebar groups a leader with members; @ the team in a conversation and you talk only to the leader, who breaks the task down, hands pieces to members in parallel, checks the results and reports back. The Expert team panel beside the conversation shows every member's status and each hand-off, live while it runs and replayable afterwards, and lets you stop one member's job or add an instruction for it; with "Approve the split before work starts" on, the leader waits for your go-ahead before anyone starts. Members never stall on a pop-up: anything that needs you collects in a "Needs your confirmation" strip, where approving reruns that step and a browser request can be allowed for its whole site from then on (not offered for high-risk pages or scripts). A run makes at most 40 hand-offs, a member that fails 3 in a row gets no more work that run, a hand-off with no new step for 15 minutes is stopped, a run cut off by an app restart resumes on its own, and a scheduled task can be handed to a team. Editing or renaming an expert — yourself or through Abu — keeps it in its teams, a member whose expert was deleted or changed is marked unavailable with a Remove action instead of being silently skipped, and deleting an expert a team uses asks first.
- **One set of browser permissions, shared by the built-in browser and My Chrome.** Settings → Capabilities → Browser permissions now holds three kinds of action — Browse pages (read a page, open links, click buttons, fill in forms), Upload files and Run scripts — each set once to Allow, Ask every time or Deny. Browsing is allowed by default; uploading and running scripts ask every time. A single site can be given its own exception, or blocked outright. Scheduled tasks, triggers and IM runs no longer need a switch of their own and follow the same rules you do: when an action lands on "ask", it is a dialog while you are present and an approval request over IM for an automatic run (a scheduled task or trigger sends it to its Results & approvals channel), refused if nobody answers within 5 minutes. Pages recognized as payment, transfer or government services always ask and never offer "always allow", a run stops after two refusals in a row, and it leaves a Browser task report in the conversation plus an outcome summary in the bound channel. Settings can also add a site by hand, preview what Abu may do at any address, and show under each setting whether it actually saved. The My Chrome card now shows installation details instead of reporting a closed browser as a broken connection, and a new Downloads page lists the built-in browser downloads kept with each task.
- **Browser automation copes with real-world forms, pop-ups, embedded pages and files.** Filling in a form — several fields, a click on Submit, a wait for the result — can run as one batch of up to 25 steps under a single approval that says what the batch will do, instead of one prompt per field. A page's own alert, confirm or prompt box is reported and answered instead of freezing the task until it times out, and one nobody answers within 60 seconds is cancelled, never confirmed. Fields inside embedded regions (iframes) and open shadow DOM can now be found and filled, with each embedded site authorized on its own (one dialog covers up to 5), and Abu can upload files from folders you authorized (up to 10 per upload, 20 MB each) and download files without a Save As dialog. Reading data off a page in bulk now works on a read-only copy of the page, so it no longer asks for a script approval.
- **Browser tasks keep to their own tabs and make way for you.** Two conversations running browser tasks no longer fight over the same built-in browser tab, and through My Chrome a task works on the tab it took instead of whichever tab you switch to. Switching conversations or collapsing the panel no longer closes a task's pages, Stop now also halts its browser work, and typing or navigating in a page a task is using makes its next action wait about 3 seconds, even while the task is in a long wait on that page. Closing a task's tab tells it to back off: until your next message it will not open another tab without asking.
- **Choose how many turns a task may run before it checks in.** Tasks used to stop at a fixed 200 turns with nowhere to change that; Settings → Preferences → Max turns now offers 50, 100, 200 (the default), 500, 1000 or Unlimited, and experts with no limit of their own follow it. Reaching the limit shows a card with Continue and Change the cap, and if the task hits the limit again after you continue, the card warns it may be going in circles. An IM conversation now receives the partial answer written so far instead of a stock sentence.
- **Capabilities and Security settings are easier to scan.** Settings → Capabilities now opens on three cards — Abu built-in browser, My Chrome and Control the computer — with each one's rules a level down and site permissions on a list page of their own; every switch kept its meaning and value, so nothing needs to be set again. Security leads with the default permission mode as a dropdown, and Control the computer gives each missing system permission its own Grant access button that opens the matching system setting and rechecks when you come back. The My Chrome card no longer reports a lost connection before a connection was ever made.
- **An "About the author" page in Settings.** The author's contact and support details — official-account and "Buy me a coffee" QR codes (click to enlarge), Xiaohongshu, X and GitHub links, the Abu website, copyright and the disclaimer — now share one page after Version. Version keeps only the version number, device ID and updater, and Feedback links to the new page instead of carrying its own QR code.
- **Pick an expert's or team's avatar from the built-in icon set.** The editor's avatar field is now a picker: 20 line icons in 6 tints, or leave it on the default. An avatar written by Abu itself (`icon:<icon>/<tint>`) renders as that icon instead of as raw text, and an emoji you typed earlier still shows. A value that is neither is refused when an expert is saved. The built-in and marketplace experts now come with their own icons instead of the generic robot mark. The avatar now follows the expert or team everywhere it appears: it fills the card and the details header instead of sitting as a small mark inside the slot, and it shows on the chip in the message box and in the list that drops down when you type @.
- **A new expert introduces itself the first time you talk to it.** Open an expert's details and choose "Start a conversation" or one of its suggested prompts; after your first message it introduces itself — what it can do and how to begin — and that introduction stays in the conversation so you can come back to it. Nothing is added to your conversation list until you actually send something. When you ask Abu to create an expert or a team, it now proposes a configuration first and asks before writing anything.
- **Browser tasks finish what they start, and switching conversations no longer interrupts them.** A comparison keeps each page on its own tab; a pop-up the page itself opens keeps its original submit behavior; you can take over a page, finish something by hand and give it back without losing the form; a child run keeps the result page it asked for and loses the authority to act the moment it ends; a cross-origin embedded form needs that frame approved on its own, and a stale page reference can no longer be replayed into a write. Switching conversations restores each conversation’s right-hand panel, selected tab and width, keeps its browser pages and terminal processes alive, and leaves a panel you collapsed collapsed; a delayed pop-up or preview stays with the conversation it came from.

### 🐛 Fixes

- **Interactive connector views initialize reliably and cancel pending actions when closed.** Each embedded view now starts after its message bridge is ready, with one initial navigation. Closing the view cancels an action waiting for approval before it can call the connector.
- **A connector you switch off stays off**: switching one off on its card used to disconnect it for that session only — Abu reconnects every server still marked enabled at the next launch, and nothing in the UI ever marked one disabled, so no connector could actually be turned off. Off is now remembered until you turn it back on, and refreshing the first-party Chrome bridge's launch command on upgrade no longer re-enables it.
- **The connector marketplace now shows which entries you have already added**: added and not-yet-added cards used to look identical, leaving the toggle in the corner as the only clue — a disconnected server you had added looked exactly like a catalog entry you had never touched. An added card now carries a small dot beside its name, coloured for connected (green), connecting (amber), errored (red) or not connected (grey), with the state spelled out on hover; added entries also sort ahead of the rest. Entries you have not added stay clean. Cards under Mine show the same status.
- **An expert team can no longer be renamed onto another team's name**: creating one already refused a duplicate name, renaming did not. Two teams sharing a name meant asking Abu to edit that team only ever reached the first one, and renaming your own team to a built-in team's name slipped past the rule that built-in teams cannot be edited. Rename now follows the same rule as create: the name field turns red and Save is disabled.
- **The Settings window no longer covers the traffic lights on macOS.** On a 1200×800 window its top-left corner sat on the green button; it now starts below the window controls and keeps its size on shorter windows. Windows is unchanged.
- **The plugin market is easier on the eyes and expert names no longer get cut off.** Install on every market card was a solid orange button, so a page of 292 plugins had no single thing to look at; it is now a light clay button (Update stays solid, since it is rare and worth noticing), and Start chat on an expert's or a team's details moved to the bottom bar as a solid button, where the plugin and connector details keep theirs. Expert cards drop the tool-count badge — the tools and where an expert came from are in its details — so a six-character name fits at four columns; a card only shows a badge when an expert's tools field cannot be read. Plugins whose marketplace was removed sit in a group headed "Marketplace removed", aligned with the cards above, with one line saying they still work and can be uninstalled from their details. Under Connectors, a catalog server you installed (memory, sequential-thinking) and the browser bridge Abu sets up itself now appear on Market only, with their switch, instead of on both shelves; Mine is the servers you added by hand.
- **Suggested prompts on a new task opened from an expert or expert team now sit on a fixed two-column grid**: the three chips used to size themselves to their text and drift with the wording; they now share the default new-task grid, so every cell has the same width and position.
- **A built-in skill covered by your own skill of the same name no longer vanishes from Market.** It stays on the shelf with a Covered badge, so you can see which item your copy replaced.
- **An expert's tool list is now enforced the same way everywhere.** An expert whose file names no tools keeps inheriting the tools available at run time, and a list in the file still narrows it; that list is now checked when a tool is executed, not only in what the model sees, and when an expert you created yourself leads a team, its own list is no longer dropped. Abu's own view of what is callable (the capability snapshot) and the runtime inventory now come from one place, and it reports connector tools by the names they are actually called by. Saving an expert with a tool name that does not exist is refused instead of silently kept. Tools from a connector you switched off are refused right away, even while its connection is still open.
- **Browser-filled form values no longer leak into diagnostic bundles.** The browser `fill` tool echoed the value it wrote — a login password included — back into its result, and the diagnostic export preserves tool results verbatim, so an exported bundle could carry that password in plaintext (observed in a v0.42.0 bundle). Fixed at both ends: the extension now confirms a fill on a self-declared sensitive field (`type="password"`, password/OTP/`cc-*` autocomplete) without echoing the content, and the diagnostic scrubber structurally redacts fill values — the tool's `value` input, its echoes in results, batch fill steps, `previousValue`, and conversations recorded before this fix. The scrubber also reuses the memory-hygiene credential detector, so vendor-key shapes the memory gate catches can no longer sail through a bundle.
- **An expert that stops short no longer reads as done.** When an expert Abu hands work to runs out of turns, is interrupted, or errors, the reason now travels in the hand-off result text itself — not just in metadata only Claude-family providers can carry — so Abu (or a team's leader) treats the step as unfinished instead of quietly taking the work over. Batch sub-task lines are marked the same way. Hitting the turn cap in an @-mention hand-off, which used to end in silence on a truncated answer, now says the task is not finished; in the main conversation the old "Completed N turns" line is replaced by the turn-limit card described under Features.
- **Sandbox blocks say what was actually blocked.** A command the sandbox refused to *run* (a setuid binary such as `ps`) was reported as a blocked file write and raised an "authorize this directory" toast pointing at an unrelated path. Execution denials are now their own class, and a denial the output cannot attribute is reported as unclassified instead of being called a write. The toast is limited to real write blocks — read-only and unclassified blocks no longer raise it — while every block still reaches the agent in the command output.
- **Abu no longer goes looking for a file a built-in expert never had.** Abu's instructions claimed every expert has a definition file on disk, so it could try to read one for a built-in expert and then talk its way out of the error. Only experts you create have a file; the expert list Abu is given is now stated as the authoritative source.
- **Expert files saved with Windows line endings read back correctly.** The last field in an expert file's header kept a stray line-ending character when the file used Windows (CRLF) line endings, so its value read back wrong; it now reads exactly as written.
- **Saving an expert or skill can no longer overwrite or delete another one.** Creating an expert or skill under a name that is already taken — or renaming one onto such a name — used to replace the existing one's file, and a rename then deleted the renamed item's whole folder, including a skill's scripts and reference files and an expert's memory. The editors now refuse a name already in use (built-in and plugin names included, ignoring letter case) and say so under the name field; a rename moves the item's folder with everything in it; and a save that fails says so under the Save button instead of failing silently.
- **Abu can no longer overwrite an expert when it creates one.** Asking Abu in a conversation to create an expert under a name that was already taken used to replace that expert's instructions without a word, and a name shared with a built-in or plugin expert (Abu itself included) quietly took its place in every team that relied on it. Abu now saves under a taken name only when you asked it to change that very expert; otherwise it picks another name or asks you. Built-in and plugin names, names that differ only in letter case, and a name that does not match the one written inside the expert are refused, and nothing is written. The confirmation Abu shows before saving now says whether it creates a new expert or replaces one you already have.
- **Editing a project's skill now changes it where it lives.** Editing a skill that comes from a project folder, from the skills Abu writes for a project, or from the shared `~/.agents/skills` folder used to save a copy into Abu's own folder instead: your own skill with the same name was silently overwritten, and the list kept showing the project's version, so the edit never appeared. Saving now writes into that skill's own file, a rename moves its folder (scripts included) within the same place, and a rename that fails halfway puts the old text back so saving again works. Creating a new expert or skill also never replaces a file that appears under the same name at the same moment.
- **Saving an expert or skill no longer renames its folder on its own.** When a folder's name did not match the expert or skill inside it, every save quietly renamed the folder to match — inside a project folder that turned "I changed one sentence" into a folder rename in git. The folder is renamed only when you actually rename the item; an ordinary save changes the file's contents and nothing else.
- **Detail views no longer show English labels in the Chinese UI.** The source and description labels in the expert, skill, and MCP detail views, the MCP connection-error status, and the expert content view's Preview/Source buttons now follow the app language.
- **An expert you hand work to now sees the images and documents you attached.** Handing a message with attachments to an expert — by @-mentioning it, or when Abu delegates on its own — used to pass along only the text, so the expert asked where the file was. The attachments now travel with the task in their original order, and if the expert's model cannot read images or documents you get an error before anything is sent instead of the attachment being silently dropped.
- **A provider's content-safety rejection is no longer reported as a login error.** When the model provider's content-safety system refuses a request — often set off by earlier conversation history, for instance right after the context was compacted — Abu treated it as an authentication failure and showed a raw JSON block. The error card now says the provider's content-safety system rejected the request, suggests continuing in a new conversation, and lists the HTTP status, error type and trace ID the provider returned.
- **Long replies no longer make the conversation jump.** While a reply streams, the message you just sent stays put instead of being pushed around as the thinking and the answer grow — the residual movement v0.40.0 left open. The work-process header no longer pops in above "Thinking" half a second into a turn; a "Working for Ns" line now grows in smoothly, counts every second and becomes "Worked for Ns" when the turn ends.
- **A message that fails after sending no longer comes back twice.** When a sent message failed — say the provider returned an error — it stayed in the conversation marked failed with Retry, and a copy was also put back in the input box. Now only a message that was never accepted returns to the input box; one that was accepted stays in the conversation as failed, with Retry.
- **The input toolbar stays on one line in a narrow chat column.** Widening the side panel used to break the row under the input box into two lines and, in a small window, pile the controls on top of each other. The row now stays on one line and shortens its labels in a fixed order, with + and Send/Stop never moving, and dragging the panel no longer squeezes the chat column below 480 px while the window has room for it.
- **Windows now shows the sandbox switch it was already using.** On Windows, Settings → Security said the OS-level sandbox was not available and offered no switch, while commands were in fact running in a restricted Windows sandbox that could not be turned off. The page now shows the real switch (on by default) with Windows-specific wording, including that it does not isolate by file path and that its network isolation is weaker than on macOS.
- **A scheduled browser task caught up at launch keeps its browser tools.** A browser task that came due while Abu was closed, and ran right after launch, could start before the built-in browser was ready, lose every browser tool for the whole run, and still end with a "completed" report. It now waits for the browser before starting.
- **Full-page screenshots through My Chrome work, and an over-long page says so.** Full-page screenshots on the My Chrome channel had never succeeded: the page scrolled to the bottom for several seconds and then failed. They now stitch correctly, and a page too long for one image (over Chrome's 65,535-pixel side or its total-area limit) returns an error instead of handing the model an empty image as the screenshot.
- **Sandbox cards show the real reason and working buttons.** The card for a command the sandbox blocked led with a stray "stderr:" line and could drop part of the output; it now highlights the actual block reason and keeps every other line. The sandbox recovery card's buttons rendered as plain text; they are proper buttons again, the card explains both choices in one sentence, and Advanced options sits at the end of the button row.
- **The desktop pet remembers where you put it.** It used to come back in the bottom-right corner on every launch: its moves were never reported, so no position was saved, and a saved one could not be applied. Now the spot you drag it to is kept and the next launch opens the pet right there — an edge-docked, half-hidden spot and Retina displays included — while a spot on a monitor that has since been disconnected is pulled back onto a connected screen. The main window also no longer overwrites that saved spot with its own older copy the next time you change any setting.
- **Abu can no longer hide or overwrite a skill when it creates one.** When you asked Abu in a conversation to create a skill, it checked the name only against skills that were switched on and spelled exactly the same way, so it could take the name of a disabled plugin's skill, of a skill whose name differed only in letter case, or of a skill sitting behind a pending draft. Abu reads the skills it creates before your own, plugin and built-in ones, so in that project the new skill took the original's place — and on macOS and Windows it could overwrite a skill already in that folder. Abu now refuses a name any other skill uses (built-in, enterprise, a plugin's even when the plugin is disabled, your own, or one differing only in letter case) and writes nothing; an existing skill changes only when Abu edits it.
- **A project skill you switch on stays on, and no longer switches off your own skill of the same name.** Skills that come with a project folder (its `.abu/skills` or `.agents/skills`) were switched off again every time Abu rescanned skills — at startup, on switching projects, or when a skills folder changed — so turning one on in Extensions → Skills never lasted. And because the switch was remembered by name only, a project skill named like one of your own skills switched yours off in every other project too. Abu no longer changes any skill's switch on its own; a skill of yours that was switched off this way needs to be switched back on once.
- **File reads and writes in Abu's background process now do what they ask for.** The background process that runs tasks ignored a write's "only create a new file", "only if the file already exists", "append" and file-permission settings, so such a write could overwrite an existing file, recreate a deleted one, or replace a file it was meant to add to; reads ignored the setting that says which folder a path is counted from, which would have returned a different file than the one asked for. No current feature relied on those settings there — saving experts and skills, which does, runs in the app window — so nothing was lost or misread; the process now honors each of them, and refuses a setting it cannot honor instead of skipping it. A new compile-time check keeps the background process's other stand-in implementations from quietly dropping a setting the same way.
- **A skill name your organization blocks can no longer be created another way (enterprise edition).** The organization's skill blocklist was only checked when a skill was installed from a folder. Abu could still create a skill under a blocked name in a conversation, propose it as a draft, install it from npm or a URL, or rename a skill to it, and you could still save it in the skill editor, accept it as a draft, import it from a .askill or .zip package, or bring it back by reverting a skill's history. All of these now refuse a blocked name before anything is written and say that the organization's policy does not allow it; deleting such a skill still works. A package with two SKILL.md files at its root (for example `SKILL.md` and `skill.md`, which are one file on macOS and Windows) is now refused, because the one that ended up on disk could declare a different name from the one that was checked.
- **A skill your organization blocks no longer appears or runs, however it got onto your computer (enterprise edition).** The skill blocklist only stopped a skill from being written under a blocked name. A skill already on disk under that name (committed to a project, installed before the policy arrived, brought in by a plugin, or written as a plain file) still showed up in Settings → Skills and the / menu, was offered to Abu, and could be used. It is now hidden everywhere: it is not listed, cannot be started with /, and Abu cannot load it or read its files; if Abu asks for it by name, it is told your organization's policy blocks it. When your organization changes the blocklist, skill lists follow at the next policy sync without a restart, and a skill taken off the list comes back. Its files stay on disk, and deleting such a skill still works.
- **An organization MCP server blacklisted after it was installed stops running.** In the enterprise build, the administrator's MCP blacklist was checked only when a server was installed from Connectors → Organization, so a server installed earlier kept reconnecting at every launch. A blacklisted server is now disconnected at the next policy refresh (within 5 minutes) and not reconnected; it stays in the list, marked as disabled by the organization instead of connected, and taking it off the blacklist brings it back without reinstalling. Connectors you add yourself are not covered by this list.
- **A message you send the moment a reply finishes is no longer swallowed.** The guard that stops a double send was held until the previous send had completely settled, while the interface already looked ready — the reply had rendered and the send button was back — so a message sent in that window was dropped, leaving your text in the box behind a small notice. From the welcome screen it lasted longer: a task started there held the guard for the whole of its first reply, so "new task, then send" was swallowed for that entire time. A message sent in that window is now queued and goes out as soon as the previous one is accepted.
- **Work handed to an expert no longer sits at "Running" forever.** Updates travel from Abu's background process to the window in batches; if one update in a batch carried an image or document inline, the whole batch was discarded, so the step that produced it never reached a final state and the hand-off looked stuck. Only the affected update is now degraded — marked as a media transfer failure — and the rest of the batch is applied, so the step finishes.
- **A connector's own interface follows the light/dark theme.** Switching theme sent a connector's interface the new theme's name but not its colors, and the frame was never rebuilt, so any connector interface that adopts Abu's palette kept the previous theme's colors — the bundled sample's table text was unreadable in dark mode. The palette now travels with the theme.
- **A deleted expert, skill or project no longer comes back as a stale record.** Abu deliberately refuses to write a file that has been deleted since it last read it — assigning an expert its permanent id, or saving a project, skill or expert, must refuse rather than recreate. In the desktop app that refusal was a separate "is it still there?" check taken a moment before the write, so a folder emptied in exactly that moment — from Finder, or by a second Abu window — was written back anyway, leaving behind a record of something you had already thrown away. The check is now the write itself, so there is no in-between moment to lose the file in. A write that asks for a specific file permission now gets it rather than the default.
- **A skill or expert whose name is a path is no longer loaded.** Abu also reads skills from the opened project's `.abu/skills` folder, and experts from folders dropped into `~/.abu/agents` — files a downloaded project or a shared expert pack can bring along — and the name doubles as the item's folder under `~/.abu`. A name such as `../../something` used to be accepted; nothing writes to a path built from such a name today, but the per-expert memory helper would have. Such a file is now skipped with a log warning that names it, a plugin that ships such a skill is refused at install, and the memory helper refuses any name that is not a single folder name. Names with leading or trailing spaces or invisible characters (zero-width, text-direction, control) are skipped the same way; Chinese names, inner spaces and dots still work (`skill.v2`, and names written in Chinese or mixing Chinese with Latin). Every install route now also refuses the invisible C1 control characters (U+0080–U+009F) in a name — in a skill or expert name, and in a plugin, marketplace or version name — as the editors already did.
- **The expert editor accepts Chinese names again, and keeps capitals.** Creating or renaming an expert in the editor lower-cased what you typed and refused any name that was not lowercase letters, digits or dashes — so an expert named in Chinese could not be created by hand at all, and `QA_bot` silently became `qa_bot`. The editor follows the same name rule as the rest of Abu again: unicode letters and letter case are kept (a space still becomes a dash, because an @ mention cannot span one). Skill names are unchanged — they are still lowercase slugs.
- **The expert panel keeps a delegated step's progress.** Handing work to an expert used to reset the panel's step list when the next update arrived, so a long delegation looked like it had just started. Progress now accumulates across updates.
- **PDFs can be sent to Abu again, and delegated work carries its attachments.** PDFs that v0.42 accepted as file references were blocked by the multimodal attachment change; selecting, dragging, pasting and queued sending all work again (a PDF goes through `read_file` and does not consume the image budget). Automatic and batch delegation also dropped the attachment references from the parent turn, leaving the expert to ask where the file was; the child now receives the attachment references from that source turn.
- **Picking a skill or an expert no longer overwrites what you were typing.** Opening the skill or expert menu, or receiving a trial prefill, used to rewrite the text already in the composer, and a skill could only sit in the bottom toolbar with no way to say where in the text it belonged. The menus now use their own search box, so opening or dismissing one leaves your draft alone; a chosen skill is inserted at the cursor, its chip deletes as a unit, undo and redo work, copy and cut work, and typing with a Chinese input method no longer garbles it. Drafts stay separate per conversation, and a send that is refused gives the draft back.
- **Choosing an expert after an expert team no longer leaves both marked.** Picking a team and then an expert used to leave both entry chips active on the composer. An expert and a team now replace each other — from the menu, from @ suggestions, from Abu’s own recognition, or from a prefill — and only the last one you chose stays, leaving your text and attachments untouched.
- **The Market | Mine row now matches the row above it.** Two stacked rows of navigation looked inconsistent: Experts / Expert teams above used a clay-colored pill while Market / Mine below used grey — and that grey was character-for-character the same as its own hover color, so moving the mouse over Mine made it look selected. The lower row now uses the same clay pill as the row above.

### ⚠️ Behavior change

- **Browser permission for automatic runs moved from "per site" to "per kind of action, plus site exceptions".** In v0.42.0 a scheduled task, trigger or IM run looked only at the site: anything you had set to always allow was fair game. It now looks at the kind of action first — browsing is allowed, uploading files and running scripts ask every time — and site exceptions apply on top. So on a site you previously set to always allow, an automatic run that wants to upload a file or run a script will still ask you over IM first.
- **A browser action that matches more than one element stops instead of guessing.** When a page had, say, two identical Submit buttons, a click or fill used to act silently on the first one; it now changes nothing on the page and lists the candidates, so a task that relied on the first match may need to name its target more precisely.
- **Payment, transfer and government pages always ask, and two refusals end a run.** Pages recognized as payment, transfer, checkout or government services ask every time even on a site set to always allow, with no "always" option, and automatic runs refuse them outright. Declining two browser actions in a row now ends the run, while you are watching too, with a note asking what Abu should do instead.
- **Unattended runs report every ending to their channel, webhooks included.** Failed, stopped, blocked and no-progress runs used to send nothing to the task's channel; they now send the outcome, the reason and a next step. Webhook and custom-template outputs receive a short sentence plus structured outcome fields for these endings, and their payload for a successful run is unchanged.
- **Project skills are on by default.** A skill found in a project folder used to start switched off until you turned it on; it now starts on like every other skill, and you can switch it off in Extensions → Skills, where it stays off.
- **The IM webhook listener stays on this computer unless you say otherwise.** Installing a connector plugin that keeps a heartbeat used to make the local webhook port reachable from your whole network. It now binds to this machine only; a new Settings switch, off by default, opens it to the LAN when you need that. A webhook for a platform with no enabled channel is dropped before Abu's message handling ever sees it, and plugin message ids now feed the replay guard.
- **Wording: 'members' are now 'experts', 'teams' are now 'expert teams'.** Only the labels changed — features and data are the same.
- **Built-in experts now use every tool you have.** The five built-in experts (Senior Engineer, Product Manager, Data Analyst, WeChat Editor, HR Recruiter) used to carry a fixed tool list written when they were created, so they could not use your connectors, skills, file search or image tools. They now inherit the tools available at run time, the same rule as an expert you create yourself. Separately, an expert working as a delegated member can no longer create or edit experts, teams, skills, plugins, scheduled tasks, triggers, file watches or connector servers — those stay with Abu and a team leader.

## v0.42.0 · 2026-08-27

### ✨ Features

- **WeChat now carries images and files both ways.** The IM bridge can send images and files out to a WeChat user, shows a "typing…" status while the agent works, and — inbound — a photo and its caption arrive as a single turn instead of two. Inbound images actually reach the vision model now (three root causes fixed), and inbound files and videos are ones the agent can open. Questions and plan-approval requests are relayed to the WeChat user instead of stalling the run.
- **Subagent runs open as workspace tabs.** A delegated or batched subagent gets its own tab alongside browser/preview/terminal, with live per-task progress (tool name, count, status) in the batch card, and its tool access is shown and enforced — the roster is frozen at launch and can't be widened mid-run.
- **Triggers have autonomy capability tiers.** The trigger editor exposes a read-only / custom / full capability level, defaults legacy records to read-only, and warns before granting full access. `manage_trigger` can no longer widen a trigger's own tool/command/path allowlist.
- **Tool-result images survive the whole session.** A screenshot or read-file image no longer degrades to a text placeholder after the turn ends: images are snapshotted to disk, backfilled on replay, and rehydrated on conversation reload, with old inline history dehydrated to keep the ledger small.
- **Context usage now breaks down by layer.** The usage indicator shows where the tokens went instead of a single opaque number.
- **A full-window lightbox for your own images.** Composer attachments and sent user-image thumbnails now open in a dedicated full-window viewer — save the image to disk via native Save As, step through images from that message or the current composer attachment list with the arrow keys, and scroll tall images with the mouse wheel or the keyboard (Up/Down/PageUp/PageDown). The viewer steps aside on its own when the agent needs an approval — a permission or command-confirmation dialog closes it instead of hiding behind it — and clicking a disabled paging arrow no longer closes the viewer. Assistant, tool, and workspace images still open in the side preview panel.
- **Chapter rail gains a fisheye hover.** Hovering the left-margin chapter scale magnifies nearby ticks for easier targeting in long conversations.
- **Windows layout pass.** The workspace header lays out correctly on Windows, and the title bar no longer swallows clicks meant for the conversation.

### 🐛 Fixes

- **A failing WeChat message no longer strands the rest of its batch.** One message throwing mid-dispatch used to skip every later message in the same poll with no retry; each message is now isolated so the others still reach the agent.
- **A relative `read_file` path no longer loses its result image.** The snapshot now falls back to embedding the bytes instead of silently persisting nothing, so the thumbnail survives eviction and replay.
- **The updater stops claiming "up to date" when it is disabled.** The check result is three-state now, so a build without an updater no longer reports the same thing as a genuinely current one.
- **Terminal copy and text selection work as expected.** Selection and copy in the terminal tab were fixed, along with the edit-field context menu and panel reopen.
- **The work-process fold no longer hides the answer.** Collapsing the work-process group hides only process steps; assistant text and mid-loop user messages stay visible in every fold state, and narrate-first turns keep their fold.
- **Stop now reliably kills the running command's process tree.** The sidecar's run-ownership guard silently swallowed the abort dispatch, so a stopped task could leave its command running in the background. The abort callback now re-enters the owning run's context, and a failed dispatch is logged instead of dropped.
- **Approval dialogs land in the conversation that asked.** With more than one loop running, a command confirmation could be stamped with another conversation's id and filtered out of view — the run then waited forever on an approval you couldn't see. Confirmations now carry the requesting loop's id, the same way file permissions already did.
- **The temp directory no longer dead-ends on its canonical spelling.** On macOS the temp dir lives behind the `/var` → `/private/var` symlink, and both the pre-write read check and the privileged file host refused the canonical form of paths they had just approved — every read and write under the temp dir failed with an authorization prompt that could never be granted. Allowed roots are resolved to their real paths now.
- **Diagnostic upload asks for a description and a conversation.** The feedback form no longer accepts an empty report: a problem description and at least one selected conversation are required before upload. Offline export stays unrestricted.
- **Chapter rail stays inside its pane** and doesn't render on short conversations.

### ⚠️ Behavior change

- **Legacy custom triggers now fail closed when their tool allowlist is absent or empty.** They run at the read-only tier instead of treating an empty `allowedTools` list as unrestricted; only an explicit `allowedTools: ["*"]` enables the wildcard. This version has no allowlist editor in the trigger UI, so migrate affected tasks by asking an administrator to update the trigger configuration data or editing it manually.
- **Scheduled tasks now run under a frozen snapshot of the tools available at launch**, applied as both the dispatch filter and the capability ceiling. A task's tool set no longer changes mid-run.
- **File tool output and snapshots now carry canonical paths.** After a path is approved, it is resolved to its real location (e.g. `/private/var/...`, the real iCloud path) before the tool runs, closing the approval-to-execution gap — so `list_directory` / `find_files` / `search_files` output and write snapshots show the resolved path rather than the spelling you typed.

## v0.41.0 · 2026-08-22

### ✨ Features

- **Images now reach DeepSeek's vision models** — The adapter never declared DeepSeek's vision route, so an attached picture was silently swapped for a text placeholder. Vision-capable DeepSeek models now receive the actual image.
- **One oversized picture can no longer wedge a session** — Every provider route now budgets attached-image size and count at admission. Formats no route accepts are re-encoded even when their pixel dimensions are fine — previously a small `.bmp` walked straight through, entered durable history, and 400'ed every later request in the conversation. The downscale notice also survives retries, so a retried turn asking about coordinates or fine print no longer reads a shrunken screenshot believing it is full size.
- **Enter is now your choice** — Pick whether Enter sends or starts a new line. IME composition is double-guarded, so confirming a Chinese/Japanese candidate never fires a send, and Alt+Enter no longer reorders what you typed.
- **Browser tools drive enterprise admin forms directly** — Readonly comboboxes and antd-style custom dropdowns are now first-class: snapshots see them and click/select/fill operate them, instead of degrading to page scripts. Waiting for an element to disappear returns in milliseconds instead of burning the full 30-second timeout (a ref that stops resolving *is* the disappearance), and a popup hidden via `visibility:hidden` is no longer treated as live — the agent can no longer pick an option from a closed dropdown.
- **Jump around a long conversation by chapter** — A slim rail beside the transcript draws one tick per turn: the current chapter highlights as you scroll, hovering shows that chapter's title and first reply, and clicking jumps there with the familiar flash. Chapters are derived purely from the messages you already have, so every historical conversation gets the rail immediately with no migration; under 640px the rail yields to a History button in the header.
- **Conversation rows grew a "…" menu** — Hovering a conversation in the sidebar now reveals a more-actions trigger instead of a bare red delete button; rename, export, move and delete live in one menu (right-click unchanged, delete keeps its 5-second undo).
- **Model fetching without surprises** — Fetched model lists arrive unchecked instead of pre-selecting everything, built-in providers can fetch too, and the curated lists are refreshed to the current model generation. Fetch failures now tell the truth: a rejected key (401/403) is no longer shown as "this provider cannot list models" — errors are typed and carry the HTTP status — and Volcengine's fetch button appears only on plan tiers that actually support listing.
- **Windows workspace header reworked; macOS app name localizes** — The workspace header lays out properly on Windows, and on Chinese macOS locales the app now displays its Chinese name instead of the romanized one.

### 🐛 Fixes

- **The context meter told the truth about a compacted conversation** — A long conversation could read "108% used · 138.4k / 128.0k tokens" while the request being sent fit the window comfortably. The indicator was re-counting the full raw history kept for the UI, which silently undid every reduction the send path had applied. It now builds on the agent loop's own post-compression measurement and estimates only the reply still streaming. Displayed percentages are also clamped, since a reading above 100% is always a measurement artifact.
- **Image turns persist their state reliably** — Sending a picture left the turn's durable state stuck at "pending": a shallow copy of an immer draft leaked into the persistence queue, every revision for an image-carrying row failed silently, and the composer then quietly restored the just-sent draft. The leak is fixed; loading and importing now infer completion for rows whose reply demonstrably finished (so upgraded users don't see false "send failed" labels on old image turns); and retry/edit/regenerate carry the image's snapshot path, so a retried image is never re-sent empty. Pasting a copied `.bmp` also becomes a real image now, matching drag-drop.
- **Overlay dialogs are clickable again over window drag lanes** — `-webkit-app-region` is an OS-level geometry union that ignores z-index, so a dialog overlapping a drag lane had its buttons silently swallowed; ~30 dialogs now opt out explicitly and a source-scan test guards new ones. macOS header rows drag the window again.
- **Copying an image inside the app pastes an image again** — not a useless file badge.
- **Two agent-loop teardown races closed** — A follow-up can no longer be staged into a run that already ended, and a run's late cleanup can no longer delete the next turn's crash-recovery checkpoint (the in-process path now uses the same loop-guarded clear as the sidecar path).

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.40.0...v0.41.0

## v0.40.0 · 2026-08-20

### ✨ Features

- **Longer conversations cost less and start answering sooner** — The system prompt is now stable across turns: the clock is day-granularity (ask the model to run `date` when it needs the exact time), and per-turn state (todos, recalled memories) rides after the conversation instead of inside the prompt. Together with a message-history cache breakpoint, a long session stops re-billing its whole history on every request. Read-only `run_command` batches (greps, listings, file reads) now run concurrently instead of one after another, and `edit_file` tolerates whitespace drift in the quoted original rather than costing a full retry round-trip.
- **Memory recall works for Chinese** — The relevance tokenizer only split on whitespace, so a whitespace-free Chinese query was a single token that matched nothing and recall was effectively dead. Chinese queries are now tokenized into character bigrams, weighted below word matches and gated so a single shared pair cannot pull in an unrelated memory.
- **Blocking a site is now one click** — v0.39.0 shipped per-site verdicts but no way to record "no": the only way to stop being asked about a site was to approve it. The confirmation dialog now offers "block this site", and Settings › Capabilities lets an already-allowed site be switched to blocked.
- **Scheduled tasks carry their own permission mode** — A task can run at a different trust level than your interactive chat, and always-ask actions no longer offer a permanent grant.
- **New `capability_snapshot` tool** — A read-only report of what the current run can actually do.

### 🔒 Security

- **`read_tools` is now an enforced ceiling, not a request** — The unattended read-only tier promised "reads information, changes nothing" but rested on a confirmation callback that a workspace-internal `safe` command never reached, so `touch`, `mkdir`, `cp`, `node` and `npm install` all ran. The tier is now a positive allowlist enforced on the tool roster, at dispatch, and at the sidecar boundary. Any tool not classified — including MCP tools — is denied.
- **Delegation no longer escapes the tier** — An `@agent` message and `delegate_to_agent`/`run_agent_batch` forwarded neither the run's allowlist nor its blocklist, so a single message on a read-only channel could spawn a subagent with no ceiling at all. All three delegation entry points now pass both restrictions, and subagents enforce them.
- **The Computer Use safety budget actually holds** — The 30-step / 5-minute cap was enforced only in the renderer and reset at the top of every batch, so a multi-batch task never reached either limit. The budget now rides the main-process task lease and its deadline is fixed the first time it is taken.
- **Crash reports carry the shape of an error, not its contents** — Automatic error reports normalize paths, URLs, emails, CJK runs and quoted spans out of the message before it leaves the machine. Raw messages stay local, in the runtime log and in a user-initiated diagnostic bundle.
- Credential-shaped content is redacted at the memory write funnel, and raw MCP connection errors are sanitized before reaching the model.

### 🐛 Fixes

- **Stopping a stream no longer loses the partial reply** — The stop revision was written outside the conversation's serial persistence queue, so under load it could overtake the assistant row's own append, find no row to revise, and be silently dropped. The visible partial answer then disappeared on the next load, with no error anywhere on the path.
- Message history is now an append-only ledger: a crash mid-write can no longer truncate a conversation, and a stale crash-leftover snapshot can no longer overwrite a finished reply or resurrect a removed one.
- Main-process and renderer crashes are recorded locally, and a sidecar crash loop is reported instead of failing quietly.
- Computer Use stop now targets the session that owns the run rather than whichever conversation is on screen, and structured-mode `get_app_state` resolves the frontmost app correctly.
- The thinking block's placeholder → thinking → done transitions are steadier: the block now animates open and rolls up instead of remounting, the status line keeps one size and position throughout, and the streaming answer pane no longer jitters from the manual bottom-stick. Some residual movement during these transitions is still under investigation and is not fully resolved in this release.
- `delegate_to_agent` is scheduled as concurrency-safe again, so fan-out is not serialized.

### ⚠️ Behavior change

- **Deleting a single message has been replaced by redoing a turn.** None of the comparable tools ship per-message delete; all answer "redo this turn" with a rewind, and a rewind is what the durable message ledger can guarantee. Redoing a turn that is not the last one now asks first and tells you how many later turns it discards.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.39.0...v0.40.0

## v0.39.0 · 2026-08-18

### ✨ Features

- **Per-site browser authorization** — The browser action confirmation now offers "Always allow this site" next to "Just this once". Verdicts are stored per exact origin (denied > allowed > ask), visible and revocable under Settings › Capabilities, and apply to both the built-in browser and the connected Chrome bridge. Page scripting (`execute_js`) never gets a permanent grant — each run asks separately. Scheduled tasks can now act on sites you pre-authorized; everything else stays fail-closed when nobody is present.
- **Approval gates for high-consequence actions** — State-changing browser automation (click, fill, navigate, scripting) asks before acting inside your logged-in sessions, in every permission mode. Self-extension (creating a subagent, installing an MCP server, rewriting the persona) requires an explicit per-act confirmation.
- **Telemetry opt-out** — Anonymous usage/error reporting can be turned off in Settings › Diagnostics.

### 🐛 Fixes

- The close-window dialog is no longer painted over by the browser pane — quitting the app with a browser tab open works again; while any modal is up, the pane shows a frozen snapshot of the page instead of flashing to blank white.
- Browser toolbar tooltips are no longer clipped by the native webview.
- The terminal pane follows the app theme (no more fixed dark palette on light theme).
- Failed runs no longer render the same error twice; the insufficient-balance message now says what to do.
- The user's input is no longer silently dropped when a run is rejected (no API key, dispatch failure, denied confirmation, aborted precompute) — it is restored to the input box.
- Tool-call intent is persisted before tools run, so a crash mid-batch can no longer be misread as "nothing executed".
- Runtime trace events now carry the conversation id across renderer, sidecar, and host planes.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.38.1...v0.39.0

## v0.38.1 · 2026-08-16

**Root cause**: The one-time Tauri→Electron localStorage migration validated its completion sentinel against a fingerprint of the legacy database's file metadata — but merely reading that database mutates its sidecar files (SQLite WAL `-shm` on macOS, LevelDB LOCK/LOG on Windows), so the sentinel never stayed valid and the migration re-imported the stale legacy snapshot on every launch, overwriting 13 renderer stores (deleted providers resurrected after restart). Separately, a broken OS keychain surfaced only as individual API-key failures with no way to see the real cause.

**Fixes**:

- A completed migration is now permanent; legacy-source drift is logged, never silently re-applied (macOS and Windows).
- Re-entering an API key clears the "could not be decrypted" banner immediately; a failed encrypted save now shows a warning on the provider card instead of failing silently (the key keeps working via the local fallback).
- New "Encrypted key storage" diagnostics row runs a real write→read→delete probe and counts undecryptable keys, so a broken system keychain is visible at a glance; the decrypt-failure message now names the encryption-key mismatch instead of guessing a hardware change.
- Image generation: a Volcengine chat-endpoint misconfiguration now returns an actionable hint (correct image endpoint + doubao-seedream models) in tool errors and an inline settings warning; orphaned `imagegen:*` secrets left by historical migration re-runs are swept at startup (macOS).

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.38.0...v0.38.1

## v0.38.0 · 2026-08-14

### Features

- **Reliable Computer Use loop** — Desktop control now follows an enforced Observe → Act → Verify cycle. Every writable action consumes a short-lived, single-use observation state bound to the target app and process, then requires a fresh observation before another action.
- **Guided permissions and recovery** — Abu requests only the macOS permissions required by the current task, explains when a relaunch is needed, and can return to the original conversation without reusing an old authorization or accessibility session.
- **Clear model capability modes** — Models are shown as full, structured, unsupported, or unknown. Tool-capable models without image input, including supported DeepSeek configurations, can use structured accessibility data without being presented as visually capable.

### Reliability and Safety

- Consequential actions are classified again by the Electron host and require a one-attempt confirmation; an ambiguous native result stops the task instead of retrying a possible side effect.
- Stale observations, target-process changes, helper restarts, renderer reloads, and duplicate writes fail closed. Windows desktop control also serializes writes across approval and native-input paths.
- Repeated no-change observations allow one bounded recovery attempt, then stop with an explicit result rather than looping indefinitely.

### Diagnostics

- The capability page and task status now show the active target, capability mode, permission state, and Observe/Act/Verify phase.
- Local runtime traces correlate the conversation, loop, tool call, observation state, helper generation, and verification result through an allowlist that excludes prompts, screenshots, accessibility labels, user input, and tool-result bodies.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.37.4...v0.38.0

## v0.37.4 · 2026-08-14

**Root cause**: A stopped turn and its queued follow-ups were reconciled through overlapping renderer and sidecar lifecycle paths. That allowed a queued message to start before the active reply had settled, disappear during state replacement, or leave an empty assistant row after Stop.

**Fix**:

- Queued follow-ups now wait for the active turn to reach a durable terminal state, then start in order with the same visible thinking feedback as a normal message.
- Queue entries stay visible and recoverable until their own run takes ownership, preventing a follow-up from disappearing or being attached to the previous answer.
- Stopping a turn now preserves an explicit stopped result while removing only truly empty streaming placeholders; the redundant per-message running label is no longer shown.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.37.3...v0.37.4

## v0.37.3 · 2026-08-13

**Root cause**: Electron Builder 26 writes external updater blockmaps without a `blockMapSize` field. Release staging treated that missing field as permission to omit the blockmap, so the three architecture feeds could reference complete installers while their differential update metadata returned 404.

**Fix**:

- macOS Apple Silicon, macOS Intel, and Windows updater feeds now publish the external blockmap beside every referenced artifact, allowing supported upgrades to use differential downloads again.
- Release staging fails before publication if any feed-referenced blockmap is missing, and still verifies its exact size whenever the feed provides one.
- Full-installer fallback behavior is unchanged for clients that cannot apply a differential update.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.37.2...v0.37.3

## v0.37.2 · 2026-08-13

**Root cause**: On Windows, Credential Manager entries can outlive AppData. The transition startup kept retrying stale or unreadable credentials after the legacy Tauri profile had been removed, while completed migration markers did not preserve enough source evidence across later launches.

**Fix**:

- A clean reset or reinstall no longer loops on `windows-secret-migration-failed` when no live Tauri data remains.
- Completed migration markers retain source inventory and trusted v2 provenance, so later launches make the same safe migration decision.
- Real or ambiguous legacy data still fails closed; Abu never silently discards credentials that may still be recoverable.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.37.1...v0.37.2

## v0.37.1 · 2026-08-13

**Root cause**: Renderer lifecycle changes and sidecar reconnects could detach a task from its event stream, leaving the message stuck in a loading state even after the run had completed or failed.

**Fix**:

- Task events now use a dedicated, sequenced sidecar channel with status replay, so Abu can restore the existing run after a renderer reload or temporary disconnect instead of spinning indefinitely.
- Terminal states are settled exactly once and stale sidecar generations are ignored, preventing duplicate tool side effects while reconnecting.
- Connection failures now surface an explicit disconnected or reconnecting state rather than leaving the task on an ambiguous loading indicator.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.37.0...v0.37.1

## v0.37.0 · 2026-08-12

### Features

- **Reliable task execution across process boundaries** — A turn is now written to disk before execution starts, receives a bounded start acknowledgement, and settles only after its completed, failed, or interrupted state is durable. If Electron or the sidecar disconnects, Abu queries the existing run and resumes observation instead of replaying tool work.
- **Actionable diagnostic bundles** — Exports now recheck live health and include a scrubbed manifest plus a renderer-to-sidecar run timeline, making it possible to distinguish persistence, startup, first-response, cancellation, and provider failures without collecting prompts, replies, credentials, or local paths.
- **Adaptive context budgeting** — Long conversations reserve space for system prompts, tools, images, and model output before sending, then compact progressively while keeping recent user intent and tool results available.

### Fixes

- **One task owner per conversation** — Rapid sends, image attachments, scheduled tasks, triggers, and IM messages can no longer start overlapping model streams in the same conversation; text follow-ups remain safely staged for an interactive task.
- **Stop and crash recovery are durable** — Stop waits for queued frames and local persistence, removes empty streaming placeholders, preserves queued follow-ups, and recovers partial replies after app termination or sidecar replacement.
- **Custom web search status is accurate** — The AI services page now reflects a configured custom search endpoint instead of reporting the capability as unavailable.
- **Update notes follow the selected language** — Switching the interface language now refreshes the update dialog with the matching English or Chinese release notes instead of keeping the previous locale.

### Platform-Specific

- **Windows** — Python launcher commands such as `py -3` and `py -3.12` are parsed as interpreter selectors, so bundled and host Python execution no longer forwards an invalid selector to CPython.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.36.1...v0.37.0

## v0.36.1 · 2026-08-12

**Root cause**: When a conversation stopped sending, previous support bundles could not show which boundary stalled between the renderer, Electron main process, sidecar, and model request; version and update surfaces could also report stale release metadata.

**Fix**:

- Runtime diagnostics now correlate renderer, Electron main, and sidecar checkpoints with run and RPC identifiers, including sidecar readiness, first response, a 30-second no-response stall, bridge acknowledgement, cancellation, and failure stages.
- Diagnostic exports automatically include the renderer trace, pending RPCs, and sidecar state. Fields are allowlisted and scrubbed so prompts, responses, credentials, and provider response bodies are not collected.
- Diagnostics and update checks now use the live app version, actively verify update status, and display localized notes only when they match the exact release metadata.
- Website download labels and bilingual release metadata now follow the latest published GitHub Release consistently.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.36.0...v0.36.1

## v0.36.0 · 2026-08-09

### ✨ Features

- **Help opens the online documentation** — The Help entry in the account menu now opens the official website guide in your language (Chinese or English) instead of the older in-app guide, so the docs stay current without shipping a new app build.
- **Unified capability center for personal and organization tools** — The toolbox brings personal and organization-provided capabilities into one place, with per-capability scope and clearer entitlement state for enterprise-managed setups.
- **Managed Agent templates for organizations** — Enterprises can distribute managed Agent templates that appear alongside personal Agents and stay in sync through a defined extension contract.

### 🐛 Fixes

- **Enterprise capabilities fail closed** — Unlicensed local capabilities are retracted and entitlements are mirrored into the sidecar, so an organization member never sees a capability they are not entitled to.

### Changed

- **Enterprise client internals isolated behind the open-core boundary** — Gateway model integration, entitlement mirroring, and bind-flow surfaces were refactored so closed logic lives in the private module while the public repository keeps only the extension shape.

### Docs

- Installation and user guides now route through the website with refreshed terminology, and `AGENTS.md` became the single source of truth for repository conventions (`CLAUDE.md` is a thin `@import` shell).

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.35.0...v0.36.0

## v0.35.0 · 2026-08-05

### Added

- **Preview file actions are easier to reach without crowding the header** — Reveal in folder, copy path, and save as now share one compact, keyboard-dismissable menu across supported file previews.
- **Image and PDF reading controls are more complete** — Images can be zoomed, rotated, panned, and reset; PDF controls and selectable document content remain usable while moving between workspace tabs.
- **Workspace context stays visible and tab state is preserved** — New unbound tasks keep the workspace chooser available, the browser-tab entry is restored, and switching between browser and preview tabs no longer discards the active preview state.

### Security

- **Electron build tooling uses patched HTTP dependencies** — The locked `undici` versions move to `7.29.0` and `6.28.0`, resolving the current High advisory and seven related advisories without changing application runtime behavior.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.34.2...v0.35.0

## v0.34.2 · 2026-08-04

### Added

- **Unsent drafts now follow each task** — Text typed in a new or existing task is restored after switching away or restarting Abu. Draft keys are scoped to the current local or enterprise account so another account on the same computer cannot see them; file and reference attachments remain session-only.
- **Custom MCP servers can be renamed safely** — Renaming a server updates its stored identifier and rewrites matching references in conversations and projects without changing built-in servers.
- **Bailian supports pay-as-you-go plans** — The provider setup now offers the matching plan and clearer configuration guidance.

### Fixed

- **Files and folders can be dragged into Electron again** — Chat attachments and Skill imports now resolve user-dropped files through a narrow preload bridge on macOS and Windows. Attachment chips also keep a consistent trailing inset.
- **Diagnostic bundle uploads no longer fail with `no_console_url` in official builds** — The upload target is validated during packaging, malformed targets produce actionable feedback, and release CI rejects a build that would ship without a usable Console URL.
- **Stopping a task completes deterministically** — The renderer and sidecar now reconcile stop/finalization events so tasks do not remain stuck in a stopping state or lose the final partial result.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.34.1...v0.34.2

## v0.34.1 · 2026-08-02

**Root cause**: Slow network setup and package verification had no moving status, while candidate builds compiled the renderer before applying their packaged version, making an RC look like the stable release it was still downloading.

**Fix**:

- Update downloads now report three visible phases—preparing, downloading, and verifying—with an indeterminate activity bar before byte totals are known and one-decimal live progress during transfer.
- macOS and Windows release jobs now compile the renderer with the exact packaged candidate version, so About, diagnostics, and the updater agree on what is actually installed.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.34.0...v0.34.1

## v0.34.0 · 2026-08-01

### Highlights

- **Abu now ships on Electron across all supported desktops** — macOS Apple Silicon, macOS Intel, and Windows x64 use the same Electron shell, Abu frontend, sidecar, built-in skills, and bundled Node/Python runtimes. Each package is built and smoked on a matching native runner; macOS is Developer ID signed and notarized.

### Fixed

- **Native window controls behave consistently** — Windows now uses a compact system title bar with working drag, minimize, maximize, close, menus, modal masking, sidebar/search controls, and panel resizing. macOS keeps the compact traffic-light layout without placing clickable controls inside drag regions.
- **The local Chrome bridge recovers more reliably** — The extension installer opens the correct parent folder, setup text matches Chrome's folder picker, and Abu reclaims only bridge processes it can identify safely instead of silently terminating unrelated listeners.
- **Transition installs preserve a usable rollback** — Windows keeps the previous Tauri installation available for one release and converges duplicate uninstall entries correctly. macOS migration rejects unsafe links, repairs supported package-manager links, and stops before opening an empty profile when validation fails.
- **Document and Browser Bridge dependencies are security-hardened** — Excel, PPT preview, MCP runtime, and the bundled Chrome bridge now use fixed versions and pass real Excel round trips, PPT preview tests, production audits/builds, and packaged document/browser smoke.
- **Automation and local-preview boundaries are stricter** — Custom-trigger tool allowlists now apply across the main loop, sidecar, and delegated agents; default-app opening no longer constructs shell commands; HTML previews deny external requests, form submission, and popup escape paths by default.
- **Secret-store failures no longer silently lose edits** — If encrypted storage fails later in a session, Abu immediately restores its data-preserving fallback so a newly edited model or auxiliary-service key survives restart.

### Migration notes

- On the first official Electron launch, the installed Tauri profile is treated as the migration source. Abu copies conversations, sessions, settings, and supported credentials into a separate Electron data root; the original Tauri data is retained.
- If an Electron profile already exists, Abu creates a recovery backup before applying the authoritative Tauri values needed for the transition. Incomplete migration records remain retryable, and a failed migration stops startup before the new shell can write an empty state.
- Source/fork packages keep migration and the official Abu updater disabled by default. Only the official release workflow can enable them.

### Known limitations

- Windows uses a current-user NSIS installer and does not require administrator rights, but it is not Authenticode-signed yet. SmartScreen may require **More info → Run anyway**.
- The Chrome extension is distributed locally and must be loaded once through Chrome's developer mode. Microsoft Store distribution, full Windows sandbox parity, and Computer Use parity are not part of this release.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.33.0...v0.34.0

## v0.33.0 · 2026-07-19

### Added

- **AI edits are now recorded in the preview's version history** — Previously the version history only tracked your own manual saves; edits the AI made to a file left no restore point (the mirror-opposite of what you'd expect). Now every AI write/edit snapshots the file's prior state — once per turn, before the first change — so you can review and revert an AI change just like one of your own. Each is marked with a "Before AI edit" badge. Reverting also auto-snapshots the current state first, so a revert itself can be undone. Snapshots are capped at 5MB each, and the seq-0 baseline is never evicted.

### Fixed

- **Generated images no longer fail to load in the packaged app** — Images returned as base64 (e.g. Volcengine Seedream, gpt-image-1) showed "Load failed" in the installed build only: the packaged app's stricter CSP blocked the `data:`-URL decode path that dev builds allow. They now decode via `atob()`, which the CSP permits. Backends that return an image URL were never affected — which is why dev smoke tests didn't catch it.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.32.0...v0.33.0

## v0.32.0 · 2026-07-19

### Added

- **Select an element in the HTML preview → add to chat** — In the HTML preview panel, toggle "select element", hover to highlight any element on the page, and click to send it to the composer as a reference (with an optional comment as an instruction). The picker is injected server-side into the loopback-served preview and returns selections over an `origin`- and nonce-checked `postMessage` channel, so it runs only on your own local files. Hover badges, click-to-reselect, and the comment shortcut (⌘/Ctrl+J) match the document-selection toolbar.
- **Localized update notes** — The in-app update dialog and the website's "What's new" now show release notes in your language (English or Chinese), driven from a single structured source per release.

### Changed

- **Local HTML opens in the preview panel** — The manually-opened browser tab's entry points are hidden; local HTML files are viewed — and now inspected — in the preview panel, where UTF-8 charset and the source toggle already live. The browser tab stays available programmatically for a future agent-browsing surface.

### Fixed

- **Markdown**: a single tilde `~` no longer renders as strikethrough — only `~~x~~` does.
- **UI**: selected/active items are now visible on the recessed canvas; scrollbars stay hidden app-wide until you scroll; the update-download progress bar no longer animates its width oddly.
- **Theme**: the Windows native title bar now follows the app's dark mode. Upgrading users are reset once to the default light theme on this update.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.31.0...v0.32.0

## v0.31.0 · 2026-07-18

### Added

- **Multi-tab right-panel workspace** — The file-preview panel becomes a multi-tab workspace: multiple files previewed side by side (kept alive while hidden), a real PTY terminal (portable-pty backend + xterm.js frontend), and a native-webview browser tab that loads any site without iframe X-Frame-Options limits — with a task-summary default tab.
- **Card-on-canvas main-window redesign** — A card-based visual hierarchy, a top bar aligned to the macOS traffic lights, and the toolbox & automation folded into an in-layout card grid (fixed-size cards + auto-fill grid + a unified enable toggle).
- **Conversation full-text search over FTS5** — The sidebar conversation-search modal is wired to SQLite FTS5, searching across history by title + body.
- **Account menu + settings navigation** — The three bottom-sidebar buttons collapse into an avatar popover (inline theme/language switches, real check-for-update flow); settings are regrouped.

### Changed

- **8-token typography scale** — All font sizes migrate to an 8-step `--text-*` token scale (font-size + line-height + font-weight bound together); px hardcodes and named sizes are eliminated. Reading body is set to 14px and heading weight is capped at 600.
- **Semantic + link color tokenization** — Link and status colors are consolidated into `--abu-{danger/warning/success/info}` (fg/solid/bg roles) plus a dedicated `--abu-link`; 765 raw Tailwind color usages are tokenized and brought to WCAG AA, and `--abu-text-muted` is raised to AA.

### Fixed

- **Message-list bottom-lock + search jump** — The virtualized message list now locks to the bottom on open/switch; search-hit navigation lands with a fading highlight.
- **`cn()` dropping font-size tokens** — Fixed tailwind-merge misclassifying `text-[var(--)]` as a font-size and silently dropping the token (root-fixed via extendTailwindMerge, app-wide).
- **Workspace tab interactions** — Tab drag actually reorders (neutral drop indicator), the close (×) no longer starts a drag, the PDF worker loads via Vite `?url` with a memoized file object (fixes "object can not be cloned"), and the panel-collapse button is restored.
- **PTY child-process cleanup** — Reap the child when a terminal is killed; clean up orphans on a spawn race.
- **macOS top-bar clickability** — The + button above the tab strip no longer sits under the macOS drag region.

**Full Changelog**: https://github.com/PM-Shawn/Abu-Cowork/compare/v0.30.0...v0.31.0

## v0.30.0 · 2026-07-16

### Added

- **会话全文搜索**：侧栏新增会话级全文搜索，基于 SQLite FTS5（trigram 分词，支持中文），可跨历史会话按内容检索，配套单字符即搜、整行点击、自然收起的搜索交互。Conversation-level full-text search over FTS5.
- **AI 安全删除到废纸篓**：新增 `delete_file` 工具，AI 删除文件走系统废纸篓（可在访达/资源管理器恢复）而非永久删除，并加了删除礼仪提示与灾难性删除目标的硬拦截。Safe delete to trash instead of permanent removal.
- **长会话 `/compact`**：手动 `/compact` 命令主动压缩上下文并保留最近一轮，配合持久化的 compact 边界标记与原生 O(1) 消息追加；分享时自动剔除边界标记保护隐私。Manual context compaction with persistent boundary markers.
- **内置 Node.js 运行时**：打包内置 Node 22 LTS，npx 系 MCP 服务器无需用户预装 Node 即可运行（系统 Node 优先，内置兜底）。Bundled Node runtime so npx-based MCP servers run out of the box.
- **图片生成收编进模型体系**：图片生成成为独立能力维度，拥有独立配置区、按厂商的适配层（火山 Seedream / 硅基流动 / 智谱等）与厂商选择器，不再靠手填端点。Image generation as a first-class, per-vendor capability.
- **预览面板多格式升级**：缩放控件、应用内全屏（Esc 退出）、「在应用/浏览器中打开」统一、CodeMirror 编辑器跟随明暗主题、pptx 默认白底、mermaid 触控板捏合缩放、删除工作区文件夹后恢复自动重识别。Zoom, fullscreen, open-in-app, theme-aware editor, pinch-zoom.
- **聊天消息列表虚拟化**：基于 react-virtuoso 虚拟化长会话消息列表，流式跟随到底与「回到最新」跳转，退役旧的 useAutoScroll。Virtualized chat list with stick-to-bottom + jump-to-latest.
- **诊断反馈增强**：反馈打包支持多选会话、附加文字描述与截图，草稿跨页面持久化。Diagnostic feedback bundle with multi-select, description & screenshots.
- **账户菜单 + 设置导航改版**：左下角三按钮收进头像 popover（内联切主题/语言、接真实检查更新流）；设置从 13 个 tab 重组为 5 个细线分簇。Account popover + regrouped settings navigation.

### Fixed

- **日志目录路径分隔符**：`appData` 路径拼接缺分隔符，日志曾被写进兄弟目录 `com.abu.app*logs`；现正确落在 app-data/logs。
- **`_parse_error` 与日志预览解耦**：工具参数日志预览（2000 字）与回放的 `_parse_error` 截断（200 字）解耦；空的 Claude 工具 input 兜底为 `{}`，弱模型发送空/未转义参数不再崩。
- **OpenAI 兼容适配层加固**：修复 tool-call、文档与超时相关的边界问题；`edit_file` 逐字替换 + 空路径边界校验；`@agent` 中止正确上报为 aborted，MCP tools-changed diff 修正。
- **图片生成回退修复**（发版前 review）：恢复零配置文生图回退（未配置图片后端时走当前 OpenAI provider）；迁移的 API key 在瞬时解密失败时不再被永久孤立；补回默认 size；厂商经代理域名时尺寸策略仍生效。
- **预览「在应用中打开」跨平台修复**：opener 白名单拒绝路径（Windows 非 $HOME 盘符、Linux /opt 等）时回退到 shell 打开，恢复旧行为。
- **recall 计数 / FTS 搜索 / 计数一致性**：会话在内存时 recall 优先用准确的内存条数，编辑/重试截断后不再多报；FTS MATCH 路径对查询做 trim，前后空格不再影响结果；ghost 消息删除的 catalog 计数与落盘 +1 平衡。

### English Summary

v0.30.0 is a feature release. Highlights: conversation-level full-text search (FTS5), AI safe-delete to the system trash, a manual `/compact` command with persistent boundary markers, a bundled Node.js runtime so npx-based MCP servers work without a user-installed Node, image generation promoted to a first-class per-vendor capability, a multi-format preview upgrade (zoom / fullscreen / open-in-app / theme-aware editor), a virtualized chat list, a richer diagnostic feedback bundle, and an account-menu + settings-navigation redesign. It also folds in a pre-release code-review pass that restored the zero-config image path, fixed a migration that could orphan an image API key, restored cross-platform "open in app", and corrected conversation message-count reporting and FTS whitespace handling.

## v0.29.0 · 2026-07-12

### Added

- **Workspace file tree + code canvas**: a file tree in the left panel — click a file to preview it, right-click to create / rename / delete (delete goes to the system trash, recoverable from Finder). Source files are editable inline in a CodeMirror editor with debounced auto-save, the preview auto-refreshes when a file changes, and per-file version snapshots let you roll back.
- **Declarative progress panel**: the model now declares its plan steps and each step's status directly (via `report_plan`) instead of the framework inferring progress from tool-call order. This is accurate for steps that use several tools or none, where the old positional inference drifted.
- **Inline visualization widgets**: new `show_widget` / `read_me` tools render charts, HTML, and diagrams inline in the chat; static-structure diagrams route to Mermaid. Includes a modest design system and a host runtime (theme sync, `sendPrompt`, error/canvas handling).
- **Multi-endpoint provider presets**: vendors with several access plans (Volcengine API / Coding / Agent, Bailian Token Plan / Coding, Zhipu, …) are now curated presets with per-plan base URLs, formats, and models. The add / edit AI-service dialog was unified into a single modal.
- **Per-model capabilities**: tool-calling, vision, reasoning, and token limits are now declared per model rather than per provider, so one provider can mix vision and non-vision models without the capability of one bleeding onto another (store v40 migration).

### Fixed

- **Newly-added builtin preset providers now sort to the front** (newest-first), matching how custom providers already behaved — previously a preset stayed stuck at its catalog position.
- **Diagnostics surface real failures**: empty error bodies fall back to a meaningful message (e.g. `HTTP 404 · not_found`), and a real per-provider call failure downgrades a misleading "passed" self-check to a warning.
- **Inline HTML widget white-screen** rendering fixed.

### Improved

- **macOS release builds are Developer ID signed + notarized**.

## v0.28.2 · 2026-07-10

### Fixed

- **Image conversations no longer brick after a restart**: uploaded images are persisted with their base64 stripped (only the file path is kept, to save disk), but the LLM send path used that empty data directly. After an app restart the reloaded history carried empty base64, so the provider rejected the whole request (`Invalid base64 image_url`) and the conversation froze on **every** following turn — plain text included — forcing a brand-new conversation. The base64 is now re-read from the image file (or its snapshot) before sending, and degrades to a text placeholder when the file is gone, so an empty image can never reach the model. Long-standing (image stripping exists since v0.10); an update surfaced it by forcing the restart that reloads the stripped copy.

## v0.28.1 · 2026-07-10

### Fixed

- **File preview split no longer crushes the chat**: when a file preview is open, the chat column now keeps a stable width and the preview flex-fills the rest — so opening the sidebar shrinks the preview instead of squeezing the chat into vertical one-character-per-line text. The preview also stays the big "main stage" (~60% of the window). The composer's status line was tidied up too: the redundant request count was dropped and the line no longer wraps.

## v0.28.0 · 2026-07-10

### Added

- **Doc comment-to-chat**: select any snippet in the markdown preview, attach a note, and send it back to the agent as a reference chip. Selections leave an in-place highlight trail (`CSS.highlights`), the selection toolbar positions itself edge-aware and dismisses on scroll, and the reference is serialized into your message on send.
- **Full internationalization (P1–P4)**: the app now follows your UI locale everywhere, and a new locale-driven output-language mechanism controls the reply language independently of the prompt language (Chinese stays Chinese; English follows your message). LLM-facing prompts and tool descriptions were English-ized (P1–P2), and tool result strings, command-safety prompts, the built-in MCP catalog, project rules / `ABU.md` / `/init` output, and agent runtime status/errors were localized bilingually (P3–P4). UI strings across the model selector, file attachment, permission card, memory badges, marketplace catalog, computer-use overlay, and settings were localized as well.

### Fixed

- **CJK mojibake in HTML previews**: generated HTML now declares UTF-8, so Chinese/Japanese/Korean text no longer renders as garbled characters in the preview.
- **Markdown tables collapsing to vertical CJK text**: table columns no longer shrink to one-character-per-line vertical stacks.
- **User-message markdown invisible on the light theme**: headings, blockquotes, bold, and inline code in user messages were hard-coded to white (a leftover from the dark-bubble era) and disappeared on the light theme — now readable in both themes.

## v0.27.0 · 2026-07-09

### Added

- **Better multi-model compatibility**: request parameters are now translated per provider through an expanded normalization pipeline, so more OpenAI-compatible / third-party models work out of the box without manual tweaking.
- **Complete `finish_reason` handling + compatibility observability**: abnormal stream endings are handled safely, and compatibility events are surfaced as diagnostics instead of being silently swallowed.
- **Advanced capabilities are now editable after adding a model**: the "advanced config" section (tool calling, vision, reasoning, per-model token limits) appears in a provider's edit form too — previously it only existed at add-time, so caps couldn't be changed later. It's also now available for Anthropic-format custom endpoints, which are often proxies fronting non-Claude models (fields that don't apply are hidden).

### Fixed

- **Mermaid diagrams and HTML widgets broke in packaged builds**: in the released (non-dev) app, Mermaid nodes rendered as black blocks and HTML widgets collapsed into unstyled vertical text, because the production Content-Security-Policy stripped runtime-injected inline styles. Both now render correctly.
- **Advanced-settings checkboxes were un-checkable on macOS**: the capability checkboxes in the add/edit provider form couldn't be toggled on macOS.
- **Safe tool-call flush on abnormal `finish_reason`**, plus a Gemini multi-call signature fix.

### Improved

- **English-first marketing site**: the landing page and docs now lead with English, with zh-CN companion pages alongside.

## v0.26.0 · 2026-07-08

### Added

- **Custom-model advanced configuration**: when adding a custom / local (Ollama) model, you can now declare its capabilities (tool calling, vision, reasoning, …) with checkboxes. Abu then sends only the request parameters that model actually supports, so unsupported fields no longer cause failed requests.
- **Per-model token limits**: set input / output token caps per custom model, with quick presets.

### Fixed

- **Custom API address no longer mangled**: the chat endpoint URL is normalized idempotently — pasting a full URL (with or without `/v1`, `/chat/completions`, or a trailing slash) now resolves to the correct endpoint instead of a broken concatenation.
- **gpt-5.5 + tools**: the `reasoning_effort` drop guard is now host-agnostic and respects a model's declared "no reasoning" capability, folded into the new request rule engine.
- **About page disclaimer link**: now opens the disclaimer that matches your current language.

### Improved

- **Add-model dialog polish**: validate-connection moved to the footer, a denser layout keeps the token presets visible, advanced config is collapsible, redundant copy and number-input spinners are gone, and re-selecting an already-added model works.
- **English-first repository docs**: README / SECURITY / DISCLAIMER / CHANGELOG and the language navigation now lead with English, with zh-CN companions.

## v0.25.5 · 2026-07-07

### Fixed

- **"More" wouldn't expand when a project has many conversations**: conversations under a project folder only showed the first 5, and the bottom "+N more" was supposed to expand the rest — but it was wrongly wired to "collapse the folder", and the list never had a "show all" capability, so older conversations couldn't be expanded at all. Clicking "N more" now expands all conversations in place (click "Collapse" to fold back), without affecting the folder's own expand/collapse state.

## v0.25.4 · 2026-07-07

### Fixed

- **Slow models' "thinking" mistaken for a timeout**: the streaming idle timeout is relaxed from 90s to 180s. Reasoning models that think for a long time (pauses before the first token or between tokens) are no longer cut off prematurely and forced into pointless retries; slow generation with local Ollama + tool calls is no longer killed mid-way.

## v0.25.3 · 2026-07-05

### Improved

- **Corrected reply rendering order**: thinking, execution plans, and tool calls now display in the exact order they actually happened (previously the plan was pushed to the top and thinking was folded into "called a tool", which didn't match the real process).
- **Collapsible "work process" (à la Codex)**: after a turn completes, intermediate steps (thinking / plan / tools) auto-collapse into a single "Handled X" line (or "You stopped after X" when manually aborted), highlighting only the final reply; click to expand the full timeline.
- **Less fragmentation**: consecutive "thinking + tool" steps are merged into one expandable step block, instead of a long string of repeated "thought for N seconds".
- More accurate duration on the collapsed line (never less than the sum of the visible step times).

## v0.25.2 · 2026-07-05

### Fixed

- **UI froze after clicking "Approve" in long conversations**: context compaction now runs with its own timeout (30s) plus a circuit breaker, so a slow or unstable model channel no longer stalls the whole turn. Compaction/retry now shows "Compacting long conversation context…" and "Retrying N/M…" instead of silent dead air.
- **Offline diagnostic export stuck on "Exporting"**: exporting very large conversations (thousands of messages) no longer freezes the UI — by default only the most recent 200 messages are bundled; enable "Include all messages" if you need the full history.

### Improved

- **Conversation export**: shows progress and can be cancelled at any time.

## v0.25.1 · 2026-07-04

### Improved

- **Default theme changed to light**: fresh installs now default to the light theme (previously dark), a better fit for office scenarios. Existing users who already picked a theme are unaffected and can switch between light / dark / follow-system anytime under Preferences → Appearance.

## v0.25.0 · 2026-07-04

### Added

- **Experimental features**: a new "Labs" section in Settings lets you manually enable experimental features to try out.
- **Desktop Pet**: a floating pet on your desktop that shows task status and notifications — click to type, right-click for a menu. Off by default; enable it in Labs first, then turn it on in system settings.
- **Theme switching**: dark / light / follow-system.
- **Redesigned feedback page**: add a description when uploading diagnostics, plus a new WeChat QR code.

### Fixed

- **Plan approval card restored**: fixed the approval card not showing since v0.24.0; messages typed during approval are now queued, and aborting is more robust.
- **MCP crash in packaged builds**: MCP tools no longer fail to load and crash due to Content Security Policy blocking in packaged builds.
- **Non-vision models reading images**: images are no longer sent to models that don't support vision, avoiding request errors.
- **Smoother Skill installation**: supports click-to-select / drag-and-drop upload; fixes dotfile filenames and interrupted installs.
- **Command output encoding**: command output in non-UTF-8 encodings (e.g. GBK) is no longer dropped entirely.
- **Windows permission guidance**: shows the correct guidance when Accessibility permission is missing, instead of the Mac wording by mistake.
- Permission-mode label colors and de-duplication, clearer memory tags in dark mode, and unified settings-menu styling.

## v0.13.5 · 2026-04-24

### Fixed

- 🔌 **Volcengine models no longer crash out of the box**: Volcengine defaults to the Coding Plan aggregation endpoint (an aggregation point for many vendors' models), which only accepts OpenAI-standard function tools, not Ark's proprietary `web_search` extension. Previously every message was rejected with `missing tools.function parameter`. Removed the mismatched webSearch declaration and ran a persist migration to strip stale capability flags from existing users' local cache.
- 🎞️ **PPT preview failures no longer dump a stack trace at you**: the `pptx-preview` library swallows parse exceptions on some python-pptx slides and ends up throwing raw technical errors like `undefined is not an object` to users. Replaced with a friendly fallback card: filename + "Open in PowerPoint" + "Show in file manager". PPTs that render normally are unaffected.

## v0.13.4 · 2026-04-22

### Fixed

- 🖱️ **Switching back to Abu no longer needs a "throwaway first click"**: after switching back from another app, clicking an input / button works immediately, no second click needed. Enabled macOS `acceptFirstMouse`, matching VSCode / Chrome / Figma and other mainstream desktop apps.

## v0.13.1 · 2026-04-20

### Fixed

- 🛟 **Atomic conversation-history writes**: every write path for `messages.jsonl` and `index.json` (append, replaceMessage, updateLastMessage, flushIndex, backup) now uses atomic tempfile + fsync + rename. Previously a crash mid read-modify-write (power loss, force kill, disk full) could truncate the file and lose the entire conversation history; now readers see either the old file or the new file, never an intermediate state.
- 🛟 **Crash-proof settings migration**: each version migration branch in `settingsStore` is isolated in its own try/catch. Previously an exception in one migration step failed the entire rehydrate → Zustand fell back to initial defaults → users lost all providers / models / preferences. Now a failing step is logged and skipped, and the other branches keep running.

## v0.13.0 · 2026-04-20

### Added

- 🧠 **Self-Evolving Skills: Abu learns to remember the workflows you teach it**. After running a complex flow, Abu proactively asks "Want to crystallize this into a skill?" — one click drafts it, you review and adopt, and next time you just call it by name. Settings → Soul lets you tune the suggestion frequency: off / normal / companion.

- 🔔 **Notifications now read the room: quiet during fullscreen, speak up when you're back**. Previously, notifications during fullscreen video or meetings would either interrupt you or vanish silently. Now:
  - Fullscreen / Do Not Disturb → Abu stays quiet, the menu-bar icon tracks the unread count
  - Back in the main window → a sidebar dot tells you what happened while you were away
  - Scheduled tasks, skill suggestions, errors, and messages all go through one pipeline

- 📁 **Projects: conversations can finally be organized by project**. A workspace can be upgraded to a Project, and conversations under the same folder are automatically grouped.
  - Existing conversations are backfilled into their project on startup
  - The Welcome page shows a non-blocking hint "upgrade this workspace to a project?" (can be dismissed permanently)

### Improved

- ⏰ **Scheduled-task cold-start catch-up**: scheduled tasks that should have run while the app was closed are caught up in chronological order on next launch
- ✅ **Todo lists survive restarts**: todo plans in a conversation persist locally, so you can pick up where you left off after a restart
- 🗑️ **Skill draft recycle bin**: deleted drafts go to `.trash` first and are auto-cleaned after 24h, so accidental deletes can be recovered

### Fixed

- 🐛 Creating a new conversation no longer accidentally clears the bound global workspace
- 🐛 Tool-call argument preview no longer blows up in height on very long content
- 🐛 Project Settings multi-select dropdown no longer gets clipped inside the modal
- 🐛 More reliable category display for skill drafts in the toolbox

### Notes

- ⚠️ **Known issue**: skill drafts may not appear under Toolbox → Skills on certain paths; restarting the app or switching workspaces and back usually restores them, with a proper fix in the next release

## v0.12.0 · 2026-04-17

### Security

- 🔒 **Encrypted API key storage**: API keys are no longer stored in plaintext in localStorage
  - **Windows**: uses the system Credential Manager (DPAPI encryption, bound to your login account)
  - **macOS**: local AES-256-GCM encryption, with the key derived from the hardware UUID
  - Upgrading from 0.11 migrates automatically on first launch — seamless and under 1 second
- Settings → AI Services now has a "Clear all saved keys" button at the bottom as a hard-reset escape hatch

### Notes

- ⚠️ **One-way migration**: 0.12 is not backward-compatible with 0.11. If you need to roll back, back up your API keys manually before upgrading
- ⚠️ **Switching machines**: because the key is bound to the current hardware, migrating to a new Mac or replacing the mainboard requires re-entering your API key in settings. This is a **security feature** (preventing key leakage if a backup drive is stolen); affected provider cards show a red "Please re-enter API key" prompt
- If encrypted storage fails to initialize for any reason during upgrade, Abu keeps the plaintext localStorage as a fallback and **won't lose your keys**; it migrates automatically on the next normal launch

### Fixed

- Thinking bubble stuck spinning forever when the user cancels during the thinking stream
- Occasional "Error: Request cancelled" bubble when the user cancels a request

## v0.11.3 · 2026-04-17

### Improved
- More timely auto-update checks: checks once 30 seconds after launch, then every 6 hours in the background, so you won't miss a new version even with Abu open for a long time
- Clearer changelog display, with support for Markdown lists and links

### Fixed
- Fixed a release-pipeline defect (which prevented v0.11.2 from being distributed): an incorrect `actions/checkout` step order in the release pipeline wiped the downloaded installers, leaving the `platforms` field empty in `latest.json` so clients couldn't detect the new version

## v0.11.2 · 2026-04-17

> ⚠️ This version was not successfully distributed to users due to a release-pipeline defect and has been superseded by v0.11.3. The entry is kept for the record only.

### Improved
- More timely auto-update checks: checks once 30 seconds after launch, then every 6 hours in the background, so you won't miss a new version even with Abu open for a long time
- Clearer changelog display, with support for Markdown lists and links

## v0.11.1 · 2026-04-16

### Fixed
- Context menu getting clipped at screen edges
- Modals unexpectedly closing when dragged outside

## v0.11.0 · 2026-04-16

### Added
- **In-app auto-update**: when a new version is found you can download and install it right from Settings → About, no more jumping to a browser to download manually, and updates no longer trigger the macOS Gatekeeper prompt
- The sidebar gear icon shows a red dot when a new version is available

### Improved
- Auto-update support across three platforms: macOS (Intel + Apple Silicon) and Windows

---

For older versions, see the [GitHub Releases](https://github.com/PM-Shawn/Abu-Cowork/releases).
