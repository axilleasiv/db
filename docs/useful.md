Τέλεια — το pipeline **TypeScript Host $\leftrightarrow$ AssemblyScript Wasm** δουλεύει.

Αυτή τη στιγμή το `data.wal` περιέχει την πρώτη σου δυαδική εγγραφή με δομή:
`[6 (4 bytes) | 31 (4 bytes) | "user:1" | '{"name":"Nikos","role":"admin"}']`

Μπορείς να το δεις και ωμό από το τερματικό με `hexdump -C data.wal` (ή `Format-Hex data.wal` σε PowerShell) για να επιβεβαιώσεις τα 8 bytes του header μπροστά από το κείμενο.
