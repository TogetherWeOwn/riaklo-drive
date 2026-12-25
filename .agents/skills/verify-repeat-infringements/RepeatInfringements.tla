---- MODULE RepeatInfringements ----
EXTENDS FiniteSets, Integers

CONSTANTS
  Items,
  ClosureDates

NONE == 0
UNDATED == -1
NO_BATCH == [active |-> FALSE, scope |-> "none", item |-> "none", actionInserted |-> FALSE, reqDue |-> FALSE]

VARIABLES
  entries,
  shares,
  reported,
  activeFileDisables,
  activeShareDisables,
  actionFileDisables,
  actionShareDisables,
  records,
  firstDated,
  everCopyright,
  closureRecorded,
  workerClock,
  d1Clock,
  coreMode,
  corePhase,
  coreClosedAt,
  expiryClock,
  postExpirySwept,
  inflightShareMod,
  batchPending

vars == <<
  entries, shares, reported, activeFileDisables, activeShareDisables,
  actionFileDisables, actionShareDisables, records, firstDated, everCopyright,
  closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
  expiryClock, postExpirySwept, inflightShareMod, batchPending
>>

Init ==
  /\ entries = Items
  /\ shares = Items
  /\ reported = {"f1"}
  /\ activeFileDisables = {}
  /\ activeShareDisables = {}
  /\ actionFileDisables = {}
  /\ actionShareDisables = {}
  /\ records = [i \in Items |-> NONE]
  /\ firstDated = [i \in Items |-> NONE]
  /\ everCopyright = {}
  /\ closureRecorded = FALSE
  /\ workerClock = "before_due"
  /\ d1Clock = "before_due"
  /\ coreMode = "none"
  /\ corePhase = "open"
  /\ coreClosedAt = NONE
  /\ expiryClock = "before"
  /\ postExpirySwept = FALSE
  /\ inflightShareMod = {}
  /\ batchPending = NO_BATCH

CountedItems ==
  actionFileDisables \cup (actionShareDisables \cap shares) \cup {i \in Items : records[i] /= NONE}

HasUndated == \E i \in Items : records[i] = UNDATED
HasDated == \E i \in Items : records[i] \in ClosureDates

ModerationOpenForRecords(reqClock) ==
  /\ ~(closureRecorded /\ (reqClock = "due" \/ d1Clock = "due"))
  /\ ~HasDated

ModerationOpenForActions(reqClock) ==
  ~(closureRecorded /\ (reqClock = "due" \/ d1Clock = "due"))

BeginFileCopyrightBatch(i) ==
  /\ ~batchPending.active
  /\ i \in entries
  /\ ModerationOpenForRecords(workerClock)
  /\ LET inserted == i \notin activeFileDisables IN
     /\ activeFileDisables' = activeFileDisables \cup {i}
     /\ actionFileDisables' = IF inserted THEN actionFileDisables \cup {i} ELSE actionFileDisables
     /\ everCopyright' = IF inserted THEN everCopyright \cup {i} ELSE everCopyright
     /\ batchPending' = [active |-> TRUE, scope |-> "file", item |-> i, actionInserted |-> inserted, reqDue |-> (workerClock = "due")]
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionShareDisables,
                 records, firstDated, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

BeginShareCopyrightBatch(i) ==
  /\ ~batchPending.active
  /\ i \in shares
  /\ ModerationOpenForRecords(workerClock)
  /\ LET inserted == i \notin activeShareDisables IN
     /\ activeShareDisables' = activeShareDisables \cup {i}
     /\ actionShareDisables' = IF inserted THEN actionShareDisables \cup {i} ELSE actionShareDisables
     /\ everCopyright' = IF inserted THEN everCopyright \cup {i} ELSE everCopyright
     /\ batchPending' = [active |-> TRUE, scope |-> "share", item |-> i, actionInserted |-> inserted, reqDue |-> (workerClock = "due")]
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, actionFileDisables,
                 records, firstDated, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

BeginInflightShareCopyright(i) ==
  /\ ~batchPending.active
  /\ i \in reported
  /\ i \in shares
  /\ i \notin inflightShareMod
  /\ ModerationOpenForRecords("before_due")
  /\ inflightShareMod' = inflightShareMod \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, expiryClock, postExpirySwept, batchPending>>

BeginInflightShareCopyrightBatch(i) ==
  /\ ~batchPending.active
  /\ i \in inflightShareMod
  /\ inflightShareMod' = inflightShareMod \ {i}
  /\ IF i \in shares /\ ModerationOpenForRecords("before_due")
     THEN LET inserted == i \notin activeShareDisables IN
          /\ activeShareDisables' = activeShareDisables \cup {i}
          /\ actionShareDisables' = IF inserted THEN actionShareDisables \cup {i} ELSE actionShareDisables
          /\ everCopyright' = IF inserted THEN everCopyright \cup {i} ELSE everCopyright
          /\ batchPending' = [active |-> TRUE, scope |-> "share", item |-> i, actionInserted |-> inserted, reqDue |-> FALSE]
     ELSE UNCHANGED <<activeShareDisables, actionShareDisables, everCopyright, batchPending>>
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, actionFileDisables,
                 records, firstDated, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, expiryClock, postExpirySwept>>

FinishCopyrightBatch ==
  /\ batchPending.active
  /\ LET p == batchPending
         isActive == IF p.scope = "file" THEN p.item \in activeFileDisables ELSE p.item \in activeShareDisables
         secondDeadlineOpen == ~(closureRecorded /\ (p.reqDue \/ d1Clock = "due"))
         writesRecord == ~HasDated /\ isActive /\ (p.actionInserted \/ secondDeadlineOpen)
     IN /\ batchPending' = NO_BATCH
        /\ IF writesRecord
           THEN /\ records' = [records EXCEPT ![p.item] = IF @ = NONE THEN UNDATED ELSE @]
                /\ everCopyright' = everCopyright \cup {p.item}
           ELSE UNCHANGED <<records, everCopyright>>
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, firstDated, closureRecorded,
                 workerClock, d1Clock, coreMode, corePhase, coreClosedAt, expiryClock,
                 postExpirySwept, inflightShareMod>>

ModerateFileOther(i) ==
  /\ ~batchPending.active
  /\ i \in entries
  /\ ModerationOpenForActions(workerClock)
  /\ activeFileDisables' = activeFileDisables \cup {i}
  /\ actionFileDisables' = actionFileDisables \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionShareDisables,
                 records, firstDated, everCopyright, closureRecorded, workerClock, d1Clock,
                 coreMode, corePhase, coreClosedAt, expiryClock, postExpirySwept,
                 inflightShareMod, batchPending>>

LiftFileDisable(i) ==
  /\ ~batchPending.active
  /\ i \in entries
  /\ i \in activeFileDisables
  /\ ModerationOpenForActions(workerClock)
  /\ activeFileDisables' = activeFileDisables \ {i}
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

DeleteEntry(i) ==
  /\ ~batchPending.active
  /\ i \in entries
  /\ entries' = entries \ {i}
  /\ activeFileDisables' = activeFileDisables \ {i}
  /\ UNCHANGED <<shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

HistoryPurge1095 ==
  /\ ~batchPending.active
  /\ actionFileDisables' = {}
  /\ actionShareDisables' = {}
  /\ reported' = {}
  /\ shares' = {}
  /\ activeShareDisables' = {}
  /\ UNCHANGED <<entries, activeFileDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

CoreStartWindow(d) ==
  /\ ~batchPending.active
  /\ corePhase = "open"
  /\ coreMode' = "window"
  /\ corePhase' = "window_pending"
  /\ coreClosedAt' = d
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, expiryClock,
                 postExpirySwept, inflightShareMod, batchPending>>

CoreStartImmediate(d) ==
  /\ ~batchPending.active
  /\ corePhase = "open"
  /\ coreMode' = "immediate"
  /\ corePhase' = "purge_pending"
  /\ coreClosedAt' = d
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, expiryClock,
                 postExpirySwept, inflightShareMod, batchPending>>

ReceiveWindow ==
  /\ ~batchPending.active
  /\ corePhase = "window_pending"
  /\ closureRecorded' = TRUE
  /\ corePhase' = "purge_pending"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, workerClock, d1Clock, coreMode, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

WorkerClockReachesDue ==
  /\ corePhase = "purge_pending"
  /\ workerClock = "before_due"
  /\ workerClock' = "due"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, d1Clock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod, batchPending>>

D1ClockReachesDue ==
  /\ corePhase = "purge_pending"
  /\ d1Clock = "before_due"
  /\ d1Clock' = "due"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod, batchPending>>

PurgeExpiredEntries ==
  /\ ~batchPending.active
  /\ closureRecorded
  /\ workerClock = "due"
  /\ entries /= {}
  /\ entries' = {}
  /\ activeFileDisables' = {}
  /\ UNCHANGED <<shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

ReceivePurgeWithDate(d, ackOk) ==
  /\ ~batchPending.active
  /\ corePhase = "purge_pending"
  /\ closureRecorded' = TRUE
  /\ IF ~(workerClock = "due" /\ d1Clock = "due") \/ entries /= {}
     THEN UNCHANGED <<shares, activeFileDisables, activeShareDisables, records, firstDated, corePhase>>
     ELSE /\ shares' = shares \cap (reported \cup actionShareDisables)
          /\ activeFileDisables' = {}
          /\ activeShareDisables' = {}
          /\ records' = [i \in Items |-> IF records[i] = UNDATED THEN d ELSE records[i]]
          /\ firstDated' = [i \in Items |-> IF firstDated[i] = NONE /\ records[i] = UNDATED THEN d ELSE firstDated[i]]
          /\ corePhase' = IF ackOk THEN "purge_acked" ELSE "purge_pending"
  /\ UNCHANGED <<entries, reported, actionFileDisables, actionShareDisables,
                 everCopyright, workerClock, d1Clock, coreMode, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod, batchPending>>

ReceivePurgeMissingDate ==
  /\ ~batchPending.active
  /\ corePhase = "purge_pending"
  /\ closureRecorded' = TRUE
  /\ IF ~(workerClock = "due" /\ d1Clock = "due") \/ entries /= {}
     THEN UNCHANGED <<shares, activeFileDisables, activeShareDisables, corePhase>>
     ELSE /\ shares' = shares \cap (reported \cup actionShareDisables)
          /\ activeFileDisables' = {}
          /\ activeShareDisables' = {}
          /\ corePhase' = IF HasUndated THEN "purge_pending" ELSE "purge_acked"
  /\ UNCHANGED <<entries, reported, actionFileDisables, actionShareDisables,
                 records, firstDated, everCopyright, workerClock, d1Clock, coreMode,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod, batchPending>>

AdvanceToBefore1ms ==
  /\ ~batchPending.active
  /\ coreClosedAt /= NONE
  /\ expiryClock = "before"
  /\ expiryClock' = "before_1ms"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, postExpirySwept, inflightShareMod, batchPending>>

AdvanceToAt3y ==
  /\ ~batchPending.active
  /\ coreClosedAt /= NONE
  /\ expiryClock \in {"before", "before_1ms"}
  /\ expiryClock' = "at_3y"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, postExpirySwept, inflightShareMod, batchPending>>

PurgeRepeatInfringements ==
  /\ ~batchPending.active
  /\ records' = [i \in Items |->
       IF records[i] \in ClosureDates /\ expiryClock = "at_3y"
       THEN NONE
       ELSE records[i]]
  /\ postExpirySwept' = IF expiryClock = "at_3y" /\ corePhase = "purge_acked" THEN TRUE ELSE postExpirySwept
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, inflightShareMod, batchPending>>

Done ==
  /\ ~batchPending.active
  /\ corePhase = "purge_acked"
  /\ expiryClock = "at_3y"
  /\ postExpirySwept = TRUE
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Items : BeginFileCopyrightBatch(i)
  \/ \E i \in Items : BeginShareCopyrightBatch(i)
  \/ \E i \in Items : BeginInflightShareCopyright(i)
  \/ \E i \in Items : BeginInflightShareCopyrightBatch(i)
  \/ FinishCopyrightBatch
  \/ \E i \in Items : ModerateFileOther(i)
  \/ \E i \in Items : LiftFileDisable(i)
  \/ \E i \in Items : DeleteEntry(i)
  \/ HistoryPurge1095
  \/ \E d \in ClosureDates : CoreStartWindow(d)
  \/ \E d \in ClosureDates : CoreStartImmediate(d)
  \/ ReceiveWindow
  \/ WorkerClockReachesDue
  \/ D1ClockReachesDue
  \/ PurgeExpiredEntries
  \/ \E d \in ClosureDates, ok \in BOOLEAN : ReceivePurgeWithDate(d, ok)
  \/ ReceivePurgeMissingDate
  \/ AdvanceToBefore1ms
  \/ AdvanceToAt3y
  \/ PurgeRepeatInfringements
  \/ Done

Spec == Init /\ [][Next]_vars

DistinctCountSurvivesHistoryPurge ==
  (~batchPending.active /\ expiryClock /= "at_3y") => everCopyright \subseteq CountedItems

CopyrightDisableHasRecord ==
  (~batchPending.active /\ expiryClock /= "at_3y") =>
    \A i \in everCopyright : records[i] /= NONE

UndatedNeverDeleted ==
  \A i \in Items : (records[i] = UNDATED) => i \in CountedItems

FirstClosureDateImmutable ==
  \A i \in Items :
    (firstDated[i] /= NONE /\ records[i] /= NONE) => records[i] = firstDated[i]

NoUndatedRecordAfterPurgeAck ==
  (corePhase = "purge_acked") => ~HasUndated

ExpiredAfterThreeCalendarYears ==
  postExpirySwept => \A i \in Items : records[i] = NONE

ChartBound ==
  /\ expiryClock /= "before_1ms"
  /\ inflightShareMod = {}
  /\ activeShareDisables = {}
  /\ actionShareDisables = {}
  /\ actionFileDisables \subseteq everCopyright
  /\ (d1Clock = "due" => workerClock = "due")
  /\ (corePhase = "open" => entries = Items)

====
