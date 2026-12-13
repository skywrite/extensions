---
created: 2026-12-08
updated: 2026-12-13
---

# Strong

Sync workout history from Strong and recap the day's lifting in Sky.

From this repository, install Strong with `sky extensions:add "$PWD/extensions/skywrite/strong"`.
Open **Settings → Connections → Strong** and choose **Connect to Strong**.
Sky uses the saved Strong login on this Mac or asks for it on the settings page.
Sky keeps its device identity and workout session in Keychain.
**Sync workouts** and recaps reuse that session and refresh it as needed.
Sky keeps the current refresh token when Strong renews only the access token.

If Strong requests verification, enter the six-digit code from its email in Sky and choose **Verify and sync**.
Keep the sign-in in the same Sky settings screen. You can close the tab and return while the code is valid.
If the email is missing, open **Didn’t get the email?** and choose **Request a new code**.
This starts one new sign-in with the saved login. Use the latest code.
Opening settings, running a recap or submitting a code never retries the password.

Strong’s unofficial API uses an email form followed by a separate session request.
Opening the form in a browser leaves the return step with the mobile app.
Sky completes both steps for its own pending sign-in, following the
[Strong workout sync client](https://github.com/tolik518/strong-api-workout-sync/pull/24).
The form cookies and the email code stay in memory for that submission.
Settings shows **Connected to Strong** once Sky has read the workout feed.

| Command | Purpose |
| --- | --- |
| `sky strong:auth` | Connect and immediately sync workouts, or resume verification in settings. |
| `sky strong:import /path/to/strong.csv` | Import a workout export for recaps. |
| `sky strong:status` | Check the last import and saved session. |
| `sky strong:sync` | Update the workout cache from a saved live session. |
| `sky strong:recap` | Recap yesterday's lifts or pass a notebook day to recap it. |

Choose **Import Strong CSV** to use a workout export.
For older exports, the screen asks for the weight unit.
Imports are independent of the live cache and remain available when live sync is unavailable.
Existing `recap:strong` automations can use the compatibility command in `sky-extras`.
