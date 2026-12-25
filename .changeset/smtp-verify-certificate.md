---
'@crowi/plugin-mail-smtp': patch
'@crowi/api': patch
---

**Check mail after this upgrade.** The SMTP mail sender now verifies the server's certificate. If your SMTP server has a self-signed, expired or mismatched certificate, mail is no longer sent: fix the certificate, pass your CA with `NODE_EXTRA_CA_CERTS`, or turn on the new "Skip certificate verification" setting to send as before. A server on the same machine (`localhost`, `127.0.0.1` or `::1`) is not verified, and `localhost` always connects to `127.0.0.1`. Send a test mail from the admin screen once you have upgraded. A server that does not answer a connection is now given up on after 30 seconds.
