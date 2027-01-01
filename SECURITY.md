# Security

Write to contact@tar.fun when you find a security hole. Say what you did, what happened and which version you used, which `tarfun --version` shows. Leave out every key of a wallet and every key of locked data.

Report it there first, and write about it in public when it is fixed.

## The holes that matter most

- Anything that makes the tool pay twice or pay more than the limit you agreed to.
- Anything that makes the tool pay for a save that you did not begin.
- Anything that shows the key of a wallet, the key of locked data or the address of a node.
- Data that a reader calls VALID although it is not what was saved.
- Data onchain that makes a reader write outside the folder you chose, run something or use up your memory.

## What the tool does with your keys

It reads the key of a wallet from the path you give, and refuses it when other users of the computer can read it too. It signs on your computer and sends the signed transactions. `save` stops when that key lies in the data that you want to save. The key goes into no log and into no folder that the tool makes. To know your wallet again, the tool keeps a hash of the key with a random number in the folder `.tarfun` of your home folder.

It shows the key of locked data once. It writes the key down when you ask for that with `--key-to`.
