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
Two fixes: a note you are editing, and a recording you paused, stay as you left them.

FIXED
• Leaving a note with Back or a swipe keeps what you wrote. It used to be
thrown away, and a new note was never created.
• A recording you paused stays paused after a phone call, Siri or an alarm.
It used to start recording again by itself.

TRY
• In a folder tap +, write a few words, then tap Back instead of the
checkmark. The note should be in the list.
• Open a note, tap Edit, change it, and swipe back from the left edge. Open
it again: the change should be there.
• Start a recording, pause it, then call the phone or set a timer. When that
ends, the recording should still be paused.
