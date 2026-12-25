---- MODULE RepeatInfringements ----
EXTENDS FiniteSets, Integers

CONSTANTS
  Items,
  ClosureDates

NONE == 0
UNDATED == -1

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
  inflightShareMod

vars == <<
  entries, shares, reported, activeFileDisables, activeShareDisables,
  actionFileDisables, actionShareDisables, records, firstDated, everCopyright,
  closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
  expiryClock, postExpirySwept, inflightShareMod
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

CountedItems ==
  actionFileDisables \cup (actionShareDisables \cap shares) \cup {i \in Items : records[i] /= NONE}

HasUndated == \E i \in Items : records[i] = UNDATED
HasDated == \E i \in Items : records[i] \in ClosureDates

ModerationOpenForRecords(reqClock) ==
  /\ ~(closureRecorded /\ (reqClock = "due" \/ d1Clock = "due"))
  /\ ~HasDated

ModerationOpenForActions(reqClock) ==
  ~(closureRecorded /\ (reqClock = "due" \/ d1Clock = "due"))

PurgeDeadlineReady ==
  closureRecorded /\ workerClock = "due" /\ d1Clock = "due"

ModerateFileCopyright(i) ==
  /\ i \in entries
  /\ ModerationOpenForRecords(workerClock)
  /\ activeFileDisables' = activeFileDisables \cup {i}
  /\ actionFileDisables' = actionFileDisables \cup {i}
  /\ records' = [records EXCEPT ![i] = IF @ = NONE THEN UNDATED ELSE @]
  /\ everCopyright' = everCopyright \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionShareDisables,
                 firstDated, closureRecorded, workerClock, d1Clock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

ModerateFileOther(i) ==
  /\ i \in entries
  /\ ModerationOpenForActions(workerClock)
  /\ activeFileDisables' = activeFileDisables \cup {i}
  /\ actionFileDisables' = actionFileDisables \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionShareDisables,
                 records, firstDated, everCopyright, closureRecorded, workerClock, d1Clock,
                 coreMode, corePhase, coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

LiftFileDisable(i) ==
  /\ i \in entries
  /\ i \in activeFileDisables
  /\ ModerationOpenForActions(workerClock)
  /\ activeFileDisables' = activeFileDisables \ {i}
  /\ UNCHANGED <<entries, shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod>>

ModerateShareCopyright(i) ==
  /\ i \in shares
  /\ ModerationOpenForRecords(workerClock)
  /\ activeShareDisables' = activeShareDisables \cup {i}
  /\ actionShareDisables' = actionShareDisables \cup {i}
  /\ records' = [records EXCEPT ![i] = IF @ = NONE THEN UNDATED ELSE @]
  /\ everCopyright' = everCopyright \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, actionFileDisables,
                 firstDated, closureRecorded, workerClock, d1Clock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

BeginInflightShareCopyright(i) ==
  /\ i \in reported
  /\ i \in shares
  /\ i \notin inflightShareMod
  /\ ModerationOpenForRecords("before_due")
  /\ inflightShareMod' = inflightShareMod \cup {i}
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, expiryClock, postExpirySwept>>

CommitInflightShareCopyright(i) ==
  /\ i \in inflightShareMod
  /\ inflightShareMod' = inflightShareMod \ {i}
  /\ IF i \in shares /\ ModerationOpenForRecords("before_due")
     THEN /\ activeShareDisables' = activeShareDisables \cup {i}
          /\ actionShareDisables' = actionShareDisables \cup {i}
          /\ records' = [records EXCEPT ![i] = IF @ = NONE THEN UNDATED ELSE @]
          /\ everCopyright' = everCopyright \cup {i}
     ELSE UNCHANGED <<activeShareDisables, actionShareDisables, records, everCopyright>>
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, actionFileDisables,
                 firstDated, closureRecorded, workerClock, d1Clock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept>>

DeleteEntry(i) ==
  /\ i \in entries
  /\ entries' = entries \ {i}
  /\ activeFileDisables' = activeFileDisables \ {i}
  /\ UNCHANGED <<shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod>>

HistoryPurge1095 ==
  /\ actionFileDisables' = {}
  /\ actionShareDisables' = {}
  /\ reported' = {}
  /\ shares' = {}
  /\ activeShareDisables' = {}
  /\ UNCHANGED <<entries, activeFileDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod>>

CoreStartWindow(d) ==
  /\ corePhase = "open"
  /\ coreMode' = "window"
  /\ corePhase' = "window_pending"
  /\ coreClosedAt' = d
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, expiryClock,
                 postExpirySwept, inflightShareMod>>

CoreStartImmediate(d) ==
  /\ corePhase = "open"
  /\ coreMode' = "immediate"
  /\ corePhase' = "purge_pending"
  /\ coreClosedAt' = d
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, expiryClock,
                 postExpirySwept, inflightShareMod>>

ReceiveWindow ==
  /\ corePhase = "window_pending"
  /\ closureRecorded' = TRUE
  /\ corePhase' = "purge_pending"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, workerClock, d1Clock, coreMode, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod>>

WorkerClockReachesDue ==
  /\ corePhase = "purge_pending"
  /\ workerClock = "before_due"
  /\ workerClock' = "due"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, d1Clock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

D1ClockReachesDue ==
  /\ corePhase = "purge_pending"
  /\ d1Clock = "before_due"
  /\ d1Clock' = "due"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, coreMode, corePhase,
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

PurgeExpiredEntries ==
  /\ closureRecorded
  /\ workerClock = "due"
  /\ entries /= {}
  /\ entries' = {}
  /\ activeFileDisables' = {}
  /\ UNCHANGED <<shares, reported, activeShareDisables, actionFileDisables,
                 actionShareDisables, records, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, postExpirySwept, inflightShareMod>>

ReceivePurgeWithDate(d, ackOk) ==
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
                 expiryClock, postExpirySwept, inflightShareMod>>

ReceivePurgeMissingDate ==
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
                 coreClosedAt, expiryClock, postExpirySwept, inflightShareMod>>

AdvanceToBefore1ms ==
  /\ coreClosedAt /= NONE
  /\ expiryClock = "before"
  /\ expiryClock' = "before_1ms"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, postExpirySwept, inflightShareMod>>

AdvanceToAt3y ==
  /\ coreClosedAt /= NONE
  /\ expiryClock \in {"before", "before_1ms"}
  /\ expiryClock' = "at_3y"
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, records, firstDated,
                 everCopyright, closureRecorded, workerClock, d1Clock, coreMode,
                 corePhase, coreClosedAt, postExpirySwept, inflightShareMod>>

PurgeRepeatInfringements ==
  /\ records' = [i \in Items |->
       IF records[i] \in ClosureDates /\ expiryClock = "at_3y"
       THEN NONE
       ELSE records[i]]
  /\ postExpirySwept' = IF expiryClock = "at_3y" /\ corePhase = "purge_acked" THEN TRUE ELSE postExpirySwept
  /\ UNCHANGED <<entries, shares, reported, activeFileDisables, activeShareDisables,
                 actionFileDisables, actionShareDisables, firstDated, everCopyright,
                 closureRecorded, workerClock, d1Clock, coreMode, corePhase, coreClosedAt,
                 expiryClock, inflightShareMod>>

Done ==
  /\ corePhase = "purge_acked"
  /\ expiryClock = "at_3y"
  /\ postExpirySwept = TRUE
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Items : ModerateFileCopyright(i)
  \/ \E i \in Items : ModerateFileOther(i)
  \/ \E i \in Items : LiftFileDisable(i)
  \/ \E i \in Items : ModerateShareCopyright(i)
  \/ \E i \in Items : BeginInflightShareCopyright(i)
  \/ \E i \in Items : CommitInflightShareCopyright(i)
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
  expiryClock /= "at_3y" => everCopyright \subseteq CountedItems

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
  /\ (d1Clock = "due" => workerClock = "due")
  /\ (corePhase = "open" => entries = Items)

====
