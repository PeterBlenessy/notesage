# Release v0.67.0

**Date:** 2026-11-28
**Previous version:** 0.66.0

The Inbox is now indexed like the rest of your library, long posts shared from
X no longer come out as a login page, and on iPhone a recording shows up as
soon as it is saved and can be played back. On the Mac, a recording can be
played from its card, and its transcript is read where the recording is.

The iPhone changes and the share-sheet changes could not be run on a device
before this release. If playback or the recordings list misbehaves, the
recordings themselves are not affected.

## Changes

### Features

- **Play a recording on the Mac.** Every recording in the Recordings list has a
  play button, with a scrubber once it is playing.
- **The transcript stays with the recording.** "Transcript" opens it inside the
  card, without leaving the list. Clicking a line plays from there, and the
  line being spoken is marked.
- **A page for each recording.** Clicking a recording's name opens its own
  page: play, skip 15 seconds back or forward, change speed, see how long each
  speaker talks, and follow the whole transcript as it plays.
- **Save a transcript as a document.** The copy is an ordinary note in your
  library or a project. When it is open, a player for its recording sits above
  it, and the recording's name there leads back to the recording.
- A recording that is playing keeps its controls in sight when you open
  another document, so it can always be paused or stopped.
- "Open transcript" on the card is now "Open as document" in the recording's
  menu.

### Improvements

- **The Inbox and loose notes are indexed at every launch.** With a library in
  iCloud, or in a folder other than the default, items that arrived while the
  app was closed were never indexed. Their text, tags and mentions are now
  picked up at launch, and notes in the Inbox take part in links and backlinks.
- Tags and mentions in a project inside your library are counted once, not
  twice. The duplicates left by earlier versions are removed at first launch.
- Moving the library to or from iCloud re-indexes it without a restart.
- Files ending in `.MD`, `.markdown` or `.mdx` are indexed as notes.

### Fixes

- **Long posts shared from X.** When X showed its login page in place of the
  post, the login page was saved as the article ("Artikel", "Logga in", "Öppna
  i appen"). Such a post is now saved as a preview with its real title, author,
  cover and opening lines, and says that the full text is on X. Sharing from
  Safari while logged in to X saves the whole post.
- Titles of posts shared from X are cleaned up in every language, not only in
  English.
- Pages that are almost only links and buttons are saved as a link card, not
  as an empty article.
- Two links next to each other in a saved page no longer run together.

## iOS

- **Play a recording.** Every recording, and any audio file, has a play button.
  The player has a scrubber, skip back and forward 15 seconds, and speeds up to
  2×. It works from the lock screen, pauses for calls and when headphones are
  unplugged, and remembers where you stopped.
- **Listen while reading a transcript.** An open transcript has a Play button;
  the paragraph being heard is marked, and tapping a paragraph jumps there.
- A recording made on the Mac that has not reached the phone yet shows
  "Downloading from iCloud…" and then plays.
- **A new recording appears at once.** After stopping a recording, the
  Recordings list and the count on Home did not update until you left and came
  back.
- "Saved to Recordings", and the question whether to keep a recording after
  the app was force-quit, were shown where they could not be seen. Both now
  appear on top of the screen you are on.
- Playing a recording, reading an article aloud and recording take turns:
  starting one stops the others.

## Known limits

- On the Mac, the transcript in a card and on a recording's page is for
  listening along and cannot be edited there; corrections are made in the
  transcript document. Transcripts made before timestamps were stored beside
  the note have no lines to click.
- Playback on the Mac was tested with a stand-in for the audio itself, not
  with real recordings.
- The full text of a long X post is only saved when sharing from Safari while
  logged in to X. Shared from the X app, only the preview can be saved.
- Saved pages still cannot be searched by their content: the text is indexed,
  but there is no search screen for it yet.
- On iPhone the player shows no title, and the transcript is marked by
  paragraph, not by sentence.
