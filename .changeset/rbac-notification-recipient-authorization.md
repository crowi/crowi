---
"@crowi/api": minor
"@crowi/web": minor
---

Notifications now respect who can read the page. A user who cannot read a page no longer gets a new notification for it, whether they watch the page or are @-mentioned in it, and nothing about that activity is forwarded to notifier plugins such as Slack or webhooks on their behalf. In the notification list and when a notification is opened, a page the user can no longer read, or that has been deleted, is returned without its id or path, and the web app shows it as "a page you cannot read" that is marked opened when clicked but does not navigate. Existing notification rows are not deleted, and the unread count still includes them.
