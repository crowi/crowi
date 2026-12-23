---
"@crowi/web": patch
---
Fix the profile picture settings. When choosing a picture, the round crop frame was drawn about 5% smaller than the area that was saved, and the picture could not be moved to its edges; the frame now matches what is saved. On narrow phone screens the delete button no longer runs off the edge of the card.
