------------------------------- MODULE Sync -------------------------------
EXTENDS Naturals
CONSTANTS Features, RespectHit, ReadFirst, MarkGone, RejectPartial, RequireVerified,
          AliasGate, CheckAccount, FatalStops, SafePost, StrictReject
VARIABLES pc, x
vars == <<pc,x>>
\* cn.4: 11,12 -> QQ 51/700/2. A bridge effect is independent of its response.
Init == /\ pc="start"
        /\ x=[entry |-> "none", tries |-> 0, liked |-> FALSE, applied |-> 0,
              bad |-> FALSE, suspect |-> FALSE, wrong |-> FALSE, gone |-> FALSE,
              round |-> 1, alias |-> FALSE, pending |-> FALSE, read |-> FALSE,
              ref |-> 0, catalog |-> 51, original |-> 51, sent |-> FALSE, other |-> FALSE,
              source |-> TRUE, cancelledLiked |-> FALSE, plan |-> "new",
              outcome |-> "none", rejected |-> FALSE, permit |-> FALSE, prior |-> 0]
Go(a,b) == pc=a /\ pc'=b /\ UNCHANGED x
Unverified == /\ pc="start" /\ "selection" \in Features
              /\ pc'=IF RequireVerified THEN "stop" ELSE "selected"
              /\ x'=[x EXCEPT !.suspect=~RequireVerified]
Verified == /\ "fallback" \in Features /\ Go("start","selected")
ProbeFails == /\ pc="selected" /\ pc'=IF FatalStops THEN "stop" ELSE "playlist"
              /\ x'=[x EXCEPT !.bad=TRUE]
Absent1001 == Go("selected","playlist")
ReadPlaylist == Go("playlist","snapshot")
NoSelection == /\ "selection" \in Features /\ Go("start","stop")
Source == Go("start","snapshot")
HardFailure == Go("snapshot","stop")
Incomplete == /\ pc="snapshot" /\ pc'=IF RejectPartial THEN "stop" ELSE "index"
              /\ x'=[x EXCEPT !.bad=TRUE]
PartialN == "netease" \in Features /\ Incomplete
PartialQQ == "partial" \in Features /\ Incomplete
PartialSoda == "partial" \in Features /\ Incomplete
EmptyObject == "partial" \in Features /\ Incomplete
ReadTarget == Go("snapshot","index")
Classify == /\ pc="index"
            /\ LET kind == CASE ~x.source -> "cancel"
                                [] x.alias -> "new"
                                [] x.entry="pending" -> "recover"
                                [] x.entry # "none" \/ x.liked -> "skip"
                                [] OTHER -> "new"
               IN /\ pc'=IF kind="new" THEN "search" ELSE "open"
                  /\ x'=[x EXCEPT !.plan=kind]
SearchUnique == /\ pc="search" /\ pc'="open"
                /\ x'=[x EXCEPT !.ref=x.catalog,
                     !.plan=IF x.alias /\ AliasGate THEN (IF x.entry="pending" THEN "recover" ELSE "skip") ELSE "new"]
SearchAmbiguous == Go("search","stop")
\* Only a single sync here. Race expands the queue, exclusive file and re-open.
Acquire == Go("open","locked")
OpenLedger == Go("locked","target")
RecheckTarget == Go("target","source")
RejectChanged == Go("target","stop") \/ Go("source","stop")
RecheckSource == Go("source","persist")
Suppress == /\ pc="persist" /\ pc'="dispatch"
            /\ x'=[x EXCEPT !.entry=IF MarkGone /\ x.entry="confirmed" /\ ~x.liked THEN "suppressed" ELSE x.entry]
Skip == /\ x.plan \in {"skip","cancel"} /\ Go("dispatch","end")
Begin == /\ pc="dispatch" /\ x.plan="new" /\ ~(x.alias /\ AliasGate) /\ pc'="attempt"
         /\ x'=[x EXCEPT !.entry=IF x.alias THEN x.entry ELSE "pending", !.tries=0, !.outcome="none"]
CrashAfterBegin == "crash" \in Features /\ x.tries=0 /\ Go("attempt","end")
Recover == /\ pc="dispatch" /\ x.plan="recover" /\ pc'=(IF ReadFirst THEN "has" ELSE "miss") /\ x'=[x EXCEPT !.ref=x.original]
ReadFailed == Go("has","stop")
Has == /\ pc="has" /\ pc'=IF x.liked /\ RespectHit THEN "confirm" ELSE "miss"
       /\ x'=[x EXCEPT !.read=TRUE]
CanResend == ~x.alias /\ x.entry="pending" /\ x.tries<2 /\ (x.tries=0 \/ x.outcome="rejected")
Resend == /\ pc="miss" /\ pc'=(IF CanResend THEN "attempt" ELSE "end") /\ UNCHANGED x
RecordAttempt == /\ pc="attempt" /\ pc'="account"
                 /\ x'=[x EXCEPT !.tries=@+1, !.outcome="unknown", !.rejected=FALSE]
BridgeSwitch == /\ pc \in {"account","again"} /\ "switch" \in Features /\ ~x.wrong /\ ~x.other
                /\ pc'=pc /\ x'=[x EXCEPT !.wrong=TRUE]
NotSent == /\ pc \in {"account","token","again"} /\ pc'="reject" /\ x'=[x EXCEPT !.rejected=TRUE]
AddAccount == (~CheckAccount \/ ~x.wrong) /\ Go("account","token")
PlaybackSession == Go("token","again")
RecheckToken == (~CheckAccount \/ ~x.wrong) /\ Go("again","post")
Send == /\ pc="post" /\ pc'="inflight" /\ x'=[x EXCEPT !.sent=TRUE]
Apply == /\ pc="inflight" /\ pc'="response" /\ x'=[x EXCEPT !.liked=TRUE, !.applied=@+1]
\* 401/403 on the write itself vs a failed account lookup AFTER the effect.
Refused == /\ pc="inflight" /\ pc'="reject" /\ x'=[x EXCEPT !.rejected=TRUE]
Drop == Go("inflight","end")
LoseResponse == Go("response","end")
\* HTTP 200 {} is uncertain. A bridge reporting an upstream timeout (or
\* success=true,liked=true,error=false) is also not evidence of non-execution.
MalformedAck == "protocol" \in Features /\ Go("response",IF SafePost THEN "end" ELSE "reject")
AmbiguousError == "bridge" \in Features /\ Go("response",IF StrictReject THEN "end" ELSE "reject")
Ack == Go("response","after")
PostAuthFailure == "postauth" \in Features /\ Go("after",IF SafePost THEN "end" ELSE "reject")
PostChanged == Go("after","end")
PostOk == Go("after","confirm")
MarkRejected == /\ pc="reject" /\ pc'="end" /\ x'=[x EXCEPT !.outcome="rejected"]
Confirm == /\ pc="confirm" /\ pc'="end" /\ x'=[x EXCEPT !.entry="confirmed"]
\* Alias slice ends after first ID. Second ID separately exercised by HTTP.
Again == /\ pc="end" /\ x.round<3 /\ ~x.alias /\ ~x.bad /\ ~x.wrong /\ ~x.other /\ x.source
         /\ (x.round=1 \/ x.entry \in {"pending","suppressed"})
Restart == /\ Again /\ pc'="snapshot"
           /\ x'=[x EXCEPT !.round=@+1, !.pending=x.entry="pending", !.read=FALSE, !.sent=FALSE, !.permit=x.rejected, !.prior=x.tries]
ChangeCatalog == /\ pc="snapshot" /\ x.pending /\ x.catalog=51 /\ ~x.alias /\ x.source
                 /\ pc'="snapshot" /\ x'=[x EXCEPT !.catalog=999]
UserRemove == /\ pc="snapshot" /\ x.liked /\ x.round=2
              /\ (x.entry="confirmed" \/ "lostRemove" \in Features)
              /\ pc'="snapshot" /\ x'=[x EXCEPT !.liked=FALSE, !.gone=TRUE]
CancelSource == /\ pc="snapshot" /\ x.round=2 /\ x.source /\ ~x.alias /\ pc'="snapshot"
                /\ x'=[x EXCEPT !.source=FALSE, !.cancelledLiked=x.liked]
AliasFirst == /\ pc="snapshot" /\ x.round=2 /\ ~x.alias /\ ~x.liked /\ x.source /\ x.catalog=51 /\ ~x.other
              /\ "alias" \in Features /\ pc'="snapshot" /\ x'=[x EXCEPT !.alias=TRUE]
ChangeLogin == /\ pc="snapshot" /\ x.round=2 /\ ~x.other /\ x.source /\ ~x.alias /\ x.catalog=51
               /\ pc'="snapshot" /\ x'=[x EXCEPT !.other=TRUE, !.entry="none", !.pending=FALSE,
                        !.gone=FALSE, !.liked=FALSE, !.tries=0, !.applied=0, !.outcome="none", !.rejected=FALSE, !.permit=FALSE, !.prior=0]
Done == pc \in {"stop","end"} /\ UNCHANGED vars
Next == Source \/ Unverified \/ Verified \/ ProbeFails \/ Absent1001 \/ ReadPlaylist \/ NoSelection
     \/ ReadTarget \/ HardFailure \/ PartialN \/ PartialQQ \/ PartialSoda \/ EmptyObject \/ Classify \/ SearchUnique \/ SearchAmbiguous
     \/ Acquire \/ OpenLedger \/ RecheckTarget \/ RejectChanged \/ RecheckSource \/ Suppress \/ Skip \/ Begin \/ CrashAfterBegin
     \/ Recover \/ ReadFailed \/ Has \/ Resend \/ RecordAttempt \/ BridgeSwitch \/ AddAccount \/ RecheckToken
     \/ NotSent \/ AmbiguousError \/ PlaybackSession \/ Send \/ Apply \/ Refused \/ Drop \/ LoseResponse \/ MalformedAck \/ Ack \/ PostAuthFailure
     \/ PostChanged \/ PostOk \/ MarkRejected \/ Confirm \/ Restart \/ ChangeCatalog \/ UserRemove \/ CancelSource \/ AliasFirst \/ ChangeLogin \/ Done
I1 == x.applied<=1
I2 == (x.pending /\ x.sent) => (x.read /\ x.ref=x.original)
I3 == /\ (~x.source /\ x.cancelledLiked /\ ~x.gone => x.liked)
      /\ (x.entry="suppressed" => ~x.sent)
      /\ (pc="dispatch" /\ x.gone => x.entry#"confirmed")
I4 == ~(x.bad /\ x.sent)
I5 == /\ ~x.suspect /\ ~(x.wrong /\ x.sent)
      /\ (x.other /\ pc="index" => x.entry="none" /\ ~x.pending)
\* cn.4 README:190: first send after crash is not a retry. Ghost permit means
\* actual non-execution, never inferred from the on-disk label.
I2Contract == (x.pending /\ x.sent) => (~x.alias /\ (x.prior=0 \/ (x.prior=1 /\ x.permit)))
=============================================================================
