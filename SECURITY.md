# Security

**Trust boundary: whoever controls the Bridge machine can act as its bridged
devices, and only those.**

Hyperwisor enforces that, whatever the Bridge does:

* A Bridge may speak only for devices registered as **bridged** (keyless), of
  **your** company, of the **products its key names**. A device with its own key
  can never be spoken for by a Bridge.
* A Bridge receives commands for its devices. It cannot send a command to anything.
* It is limited to 2,000 devices, 100 messages a second and 16 KB a message.
* Switch the key off in Hyperwisor and the Bridge is cut off within 15 minutes.

Protect the machine and the key: run the Bridge as its own user, keep
`HW_SECRET_KEY` in the environment or a file only that user reads, and keep
`data/` private (it holds device password hashes).

Report a vulnerability to the Hyperwisor team privately, not in a public issue.
