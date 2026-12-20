<!--
"What to Test" for the next TestFlight build. `scripts/ios-testflight.sh`
sends this to App Store Connect after uploading, so it never has to be pasted
into the web form. HTML comments are stripped; only the prose is sent.

TestFlight shows plain text: no bold, no Markdown. Line breaks and characters
survive, so the structure is made of those — and testers read it in a
notification, standing up, so it is ONE SCREEN, structured, not a wall:

  One line saying what this build is about.

  NEW
  • One feature per bullet, the user's words, what it does for them.

  FIXED
  • One fix per bullet.

  TRY
  • What to poke at, as an instruction: "Open…, then…".

Headings are upper-case words on their own line; bullets start with "•".
Leave out a section that has nothing in it. Roughly 600 characters fit a
screen; the sender warns past that.

Rewrite it for each release. Stale notes are worse than none — they send
people testing something that already shipped.
-->
Knowledge: read on the phone what your Mac has noted from your documents.

NEW
• Knowledge, in Home's … menu: the topics your documents are about. Open one
to see what they say, each claim with its quoted passage and its document.
• Search the topics by name, and go from a topic to related ones.

TRY
• On the Mac: Settings → Labs → Knowledge, and let it read the Inbox. Then
on the phone: Home → … → Knowledge.
• Open a topic, then a document from it. Back should go document → topic →
list → Home.
• No Knowledge in the menu means the library has no records yet.
