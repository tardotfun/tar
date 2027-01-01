// The TAR format, version 1. Everything that the rest of the code needs.
//
// Before anyone pays:
//   checkDraft(network, draft, { maxContent: rates.maxContent, writers: n })      throws when the opening could not be written
//   orderText(item, draft)                                                        what the payer agrees to, word for word
//   payMemo([orderHash(item, draft)])                                             the memo they sign, one hash for each item
//
// Writing one copy:
//   const p = await prepare(path, packedPath)                         measure, and pack when it saves 5%
//   const opening = { writers, size: p.size, hash: p.hash, orig: p.orig, pack: p.pack, piece: rates.maxContent, type, name, payer, paid }
//   const copy = new CopyIndex(network, item, opening, p.blocks)      then copy.add(landed) for everything that lands
//   send(dataRecords({ item, opening, data, blocks: p.blocks, skip: (k, n) => copy.has(k, n) }))
//   send(copy.indexRecords())   once all pieces are final
//   send([copy.closingRecord()])   once the index is final
//   copy.id()
// Keep `item`, `opening` and `blocks` on disk before the first send. After a restart use the same ones, never new ones.
export * from './bytes';
export * from './sha256';
export * from './record';
export * from './id';
export * from './opening';
export * from './indexing';
export * from './order';
export * from './stream';
export * from './pack';
export * from './lock';
export * from './folder';
export * from './rebuild';
