# Smart Apply – AI job application autofill

Upload your resume once. On any job application, click **Fill** and Smart Apply answers every
text box, dropdown, radio button, checkbox, date, essay question and resume upload for you.

## Install (2 minutes)
1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this `smart-apply` folder.
4. Optional: copy `my-defaults.example.js` to `my-defaults.js` and fill in answers you always give
   (sponsorship, location, self-identification). That file is git-ignored, so it never gets uploaded.
5. The settings page opens. Paste an Anthropic API key (https://console.anthropic.com/settings/keys),
   drop in your resume (PDF, .docx or text), and check the details it pulls out.

## Use
- Open a job application → click the Smart Apply icon → **✨ Fill this application** (or press **Alt+Shift+F**).
- Turn on **Auto-fill** in the popup to fill job applications as soon as they open (known job sites like
  Greenhouse, Lever, Ashby and Workday, plus any page with a resume upload).
- Green outline = filled. Blue = the AI made an educated guess (onsite, work authorization, how you heard,
  start date, and so on), so double-check it. Yellow = required field it couldn't answer, so fill it yourself.
- Essay questions: it web-searches the company first (cached for 30 days) and writes in the voice of the
  writing sample you paste in Settings.
- It never clicks Submit. Review everything first.
- Multi-page applications: run it again on each page.

## How it works
- `content.js` finds every field on the page (including inside iframes, e.g. Greenhouse embeds),
  reads its question text and options, and later fills it in a way React/Workday-style sites accept.
- `background.js` sends your profile, resume, notes and the job description to Claude in one request
  and gets back an answer for each field. Open-ended questions are written for that specific job.
- If answering one question reveals new ones, it checks again automatically (up to 2 more rounds).

## Privacy
Your key, resume and profile are stored only in this browser (`chrome.storage.local`).
They are sent only to Anthropic's API when you click Fill or analyze your resume.

## Test page
`test/test-form.html` is a sample application for trying the filler logic.
