---
'@crowi/api': patch
---

Link cards now connect only to the addresses that passed the check for private and internal networks. Every address of the site is checked, the connection uses exactly those addresses, and IPv6 addresses that embed an IPv4 address are judged by that IPv4 address.
