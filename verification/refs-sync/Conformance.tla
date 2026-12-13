---------------------------- MODULE Conformance ----------------------------
(* The model's DecideFor and GClassify against the rows that             *)
(* conformance.ts reads from the real `decide` in project.ts and          *)
(* `classification` in global.ts. A mismatch prints the rows that differ  *)
(* and fails the assumption.                                              *)
EXTENDS RefsSync, CodeTables, FiniteSets, TLC

DecideDiffers ==
  {r \in DecideRows : DecideFor(r[1], r[2], r[3]) # r[4]}
ClassifyDiffers ==
  {r \in ClassifyRows : GClassify(r[1]) # r[3]}

Report(label, rows) == rows = {} \/ (PrintT(<<label, rows>>) /\ FALSE)

\* The rows cover every input the model gives either operator.
ASSUME {<<r[1], r[2], r[3]>> : r \in DecideRows}
         = Values \X Versions \X SUBSET Versions
ASSUME {r[1] : r \in ClassifyRows} = {"none", "user", "partial", "managed"}
ASSUME Cardinality(DecideRows) = 144 /\ Cardinality(ClassifyRows) = 10
ASSUME Report("decide differs from DecideFor (refs/<name>, want, other pins, code says)", DecideDiffers)
ASSUME Report("classification differs from GClassify (model value, entry, code says)", ClassifyDiffers)
=============================================================================
