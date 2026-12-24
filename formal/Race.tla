------------------------- MODULE Race --------------------------
EXTENDS Naturals
CONSTANTS Lock, ProtectLive, Recheck, Modes, Windows, Plans
VARIABLES pc, disk, accepted, file, mode, plan, view
vars == <<pc,disk,accepted,file,mode,plan,view>>
P == {1,2}
\* Identical ready or recovery plans. For stale snapshots the prefix ending in
\* confirmation/suppression is folded. 3 denotes an abandoned lock on entry.
Init == /\ mode \in Modes /\ plan \in Plans
        /\ pc = <<"plan","plan">> /\ view = <<"-","-">>
        /\ disk=IF plan="ready" THEN "empty" ELSE plan
        /\ accepted=IF plan \in {"confirmed","suppressed","unknownHit"} THEN 1 ELSE 0
        /\ file \in (IF mode="cli" /\ "dead" \in Windows THEN {0,3} ELSE {0})
Same == UNCHANGED <<mode,plan>>
At(i,a,b) == pc[i]=a /\ pc'=[pc EXCEPT ![i]=b]
Move(i,a,b) == At(i,a,b) /\ UNCHANGED <<disk,accepted,file,view>> /\ Same
\* src/core/store.ts:acquireLock. An exclusive create publishes a pathname BEFORE its PID.
Create(i) == /\ (~Lock \/ file=0) /\ At(i,"plan","created")
             /\ file'=(IF Lock THEN i ELSE 0) /\ UNCHANGED <<disk,accepted,view>> /\ Same
PublishPID(i) == Move(i,"created","open")
\* If the clock of the waiter leads by 601s, an empty file is old by mtime.
\* seen='' makes the second read non-binding, even after the PID is saved.
SawEmpty(i) == /\ mode="cli" /\ "empty" \in Windows /\ file \in P
               /\ pc[file]="created" /\ Move(i,"plan","unlink")
\* Two contenders can both complete the last equality check on the dead PID
\* before either calls unlink. Equal content is NOT compare-and-delete.
SawDead(i) == mode="cli" /\ file=3 /\ Move(i,"plan","unlink")
AgeOut(i) == /\ mode="cli" /\ ~ProtectLive /\ file \in P /\ pc[file]#"created"
             /\ Move(i,"plan","unlink")
Remove(i) == At(i,"unlink","plan") /\ file'=0 /\ UNCHANGED <<disk,accepted,view>> /\ Same
Timeout(i) == mode="cli" /\ file \in P /\ Move(i,"plan","done")
Open(i) == /\ At(i,"open","target") /\ view'=[view EXCEPT ![i]=disk]
           /\ UNCHANGED <<disk,accepted,file>> /\ Same
Target(i) == Move(i,"target","source")
Source(i) == Move(i,"source","dispatch")
\* src/core/engine.ts (pending dispatch): pending plans must not even call has for a final entry.
Dispatch(i) == Move(i,"dispatch", IF plan="ready" THEN (IF view[i]="empty" THEN "begin" ELSE "skip")
                    ELSE IF Recheck /\ view[i] \in {"confirmed","suppressed"} THEN "skip" ELSE "has")
Has(i) == Move(i,"has",IF accepted>0 /\ plan#"suppressed" THEN "confirm" ELSE
                     IF view[i] \in {"pending0","rejected"} THEN "attempt" ELSE "skip")
Publish(i,a,b,s) == /\ At(i,a,b) /\ disk'=s /\ view'=[view EXCEPT ![i]=s]
                    /\ UNCHANGED <<accepted,file>> /\ Same
Begin(i) == Publish(i,"begin","attempt","pending0")
Attempt(i) == Publish(i,"attempt","account","unknown")
Account(i) == Move(i,"account","token")
Session(i) == Move(i,"token","again")
Check(i) == Move(i,"again","post")
Send(i) == Move(i,"post","flight")
Accept(i) == At(i,"flight","ack") /\ accepted'=accepted+1 /\ UNCHANGED <<disk,file,view>> /\ Same
After(i) == Move(i,"ack","confirm")
Confirm(i) == Publish(i,"confirm","release","confirmed")
Skip(i) == Move(i,"skip","release")
Release(i) == At(i,"release","done") /\ file'=0 /\ UNCHANGED <<disk,accepted,view>> /\ Same
Done == pc = <<"done","done">> /\ UNCHANGED vars
Turn(i) == mode="cli" \/ ~Lock \/ (\A j \in P: j=i \/ pc[j] \in {"plan","done"})
Next == Done \/ (\E i \in P: Turn(i) /\ (Create(i) \/ PublishPID(i) \/ SawEmpty(i) \/ SawDead(i)
     \/ AgeOut(i) \/ Remove(i) \/ Timeout(i) \/ Open(i) \/ Target(i) \/ Source(i) \/ Dispatch(i)
     \/ Has(i) \/ Begin(i) \/ Attempt(i) \/ Account(i) \/ Session(i) \/ Check(i) \/ Send(i)
     \/ Accept(i) \/ After(i) \/ Confirm(i) \/ Skip(i) \/ Release(i)))
I1 == accepted <= 1
Reopen == \A i \in P: pc[i]="has" => view[i] \notin {"confirmed","suppressed"}
================================================================
