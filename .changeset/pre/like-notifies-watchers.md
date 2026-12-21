---
"@crowi/api": patch
---

Liking a page now notifies the people watching it (the page creator watches it unless they stopped), and the notification reaches the notifier plugins. Unliking removes the like from those notifications in Crowi again; messages a notifier plugin already delivered elsewhere are not withdrawn.
