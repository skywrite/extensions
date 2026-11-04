import { describe, expect, test } from 'bun:test'
import { MeetingDocument } from '@skywrite/core/models'
import { markdownToHtml } from './html.ts'
import { attendeeNames, dayOf, instantOf, meetingInstants, meetingLink, relNames, setMeetingLink, updateText, updateTitle } from './meeting.ts'

const meeting = (yaml: string, body: string) => MeetingDocument.fromMarkdown(`---\n${yaml}\n---\n\n${body}`)

const body = `# Meeting

## Summary
Renewal call with Atlas about the second year.

## Key Points
- Pricing held at the first year's rate
- Legal wants a new DPA

## Action Items
- [ ] Send the DPA draft
- [x] Book the follow-up

## Transcript
Jane: hello`

describe('who and rel', () => {
  test('a single string splits on commas and "and"', () => {
    expect(attendeeNames(meeting('who: Jane Doe, Sam Rivera and Kai Hansen', ''))).toEqual(['Jane Doe', 'Sam Rivera', 'Kai Hansen'])
  })
  test('a list and wiki links', () => {
    expect(attendeeNames(meeting('who:\n  - "[[Jane Doe]]"\n  - Sam Rivera', ''))).toEqual(['Jane Doe', 'Sam Rivera'])
  })
  test('rel as a list', () => {
    expect(relNames(meeting('rel:\n  - Atlas\n  - projects/open/Renewal', ''))).toEqual(['Atlas', 'projects/open/Renewal'])
  })
})

describe('when', () => {
  test('the day comes from the MM-DD folder under the year', () => {
    expect(dayOf('/nb/time/2026/09/21-27/09-24/actions/meetings/10-00_Zoom_Jane.md')).toBe('2026-09-24')
    expect(dayOf('/nb/people/Jane.md')).toBeNull()
  })
  test('a wall time in a zone becomes the right instant, across DST', () => {
    expect(instantOf('2026-09-24', '10:00', 'America/Chicago')).toBe('2026-09-24T15:00:00.000Z')
    expect(instantOf('2026-01-15', '10:00', 'America/Chicago')).toBe('2026-01-15T16:00:00.000Z')
    expect(instantOf('2026-09-24', '10:00', 'UTC')).toBe('2026-09-24T10:00:00.000Z')
  })
  test('start and end from when:', () => {
    const doc = meeting('who: Jane Doe\nwhen: 14:00 - 14:30', '')
    expect(meetingInstants('/nb/time/2026/01/19-25/01-20/actions/meetings/m.md', doc, 'UTC')).toEqual({
      startedAt: '2026-01-20T14:00:00.000Z',
      endedAt: '2026-01-20T14:30:00.000Z',
    })
  })
  test('no readable time lands at noon', () => {
    const doc = meeting('who: Jane Doe', '')
    expect(meetingInstants('/nb/time/2026/01/19-25/01-20/actions/meetings/m.md', doc, 'UTC')?.startedAt).toBe('2026-01-20T12:00:00.000Z')
  })
})

describe('what is sent', () => {
  test('the summary setting keeps summary-shaped sections only', () => {
    const text = updateText(meeting('who: Jane Doe', body), 'Summary and next steps')
    expect(text).toContain('## Summary')
    expect(text).toContain('## Action Items')
    expect(text).not.toContain('Key Points')
    expect(text).not.toContain('Transcript')
  })
  test('full notes keep everything but the title line', () => {
    const text = updateText(meeting('who: Jane Doe', body), 'Full notes')
    expect(text).toContain('## Key Points')
    expect(text).not.toMatch(/^# Meeting/m)
  })
  test('a write-up without those sections sends the whole body', () => {
    expect(updateText(meeting('who: Jane Doe', '# Meeting\n\nJust a note.'), 'Summary and next steps')).toBe('Just a note.')
  })
  test('the title is the summary line, else who', () => {
    expect(updateTitle(meeting('who: Jane Doe\nsummary: Atlas renewal', ''))).toBe('Atlas renewal')
    expect(updateTitle(meeting('who: Jane Doe', ''))).toBe('Meeting with Jane Doe')
  })
})

describe('markdownToHtml', () => {
  test('headings, bullets, checkboxes, links, escaping', () => {
    expect(markdownToHtml('## Summary\nA <b> & [[Jane Doe]]\n\n- [ ] Send it\n- [x] Booked\n- [site](https://atlas.example)')).toBe(
      '<p><strong>Summary</strong></p><p>A &lt;b&gt; &amp; Jane Doe</p><ul><li>☐ Send it</li><li>☑ Booked</li><li><a href="https://atlas.example">site</a></li></ul>',
    )
  })
})

describe('the link in the file', () => {
  test('sets and merges under hubspot:', () => {
    const doc = meeting('who: Jane Doe', '')
    setMeetingLink(doc, { meeting: '1' })
    setMeetingLink(doc, { deal: '2', updated: '2026-09-26' })
    expect(meetingLink(doc)).toEqual({ meeting: '1', deal: '2', updated: '2026-09-26' })
    expect(doc.toMarkdown()).toContain('hubspot:')
  })
})

describe('the shapes real write-ups take', () => {
  test('a length after the time ends the meeting', () => {
    const doc = meeting('who: Jane Doe\nwhen: 2026-01-20 14:00 25m', '')
    expect(meetingInstants('/nb/time/2026/W04/01-20/actions/meetings/m.md', doc, 'UTC')).toEqual({
      startedAt: '2026-01-20T14:00:00.000Z',
      endedAt: '2026-01-20T14:25:00.000Z',
    })
  })
  test('action items with an owner in the heading count; questions and loose ends stay home', () => {
    const text = updateText(
      meeting('who: Jane Doe', '# Renewal\n\n## Meeting Summary\nWent well.\n\n## Action Items (me)\n- Send it\n\n## Action Items (others)\n- Sign it\n\n## Important Questions\n- Why?\n\n## Loose Ends\n- Maybe'),
      'Summary and next steps',
    )
    expect(text).toContain('## Action Items (me)')
    expect(text).toContain('## Action Items (others)')
    expect(text).not.toContain('Important Questions')
    expect(text).not.toContain('Loose Ends')
  })
  test('file entries in rel are not names', () => {
    expect(relNames(meeting('rel:\n  - Atlas\n  - file: 2026-01-20_call.m4a', ''))).toEqual(['Atlas'])
  })
})
