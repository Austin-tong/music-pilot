------------------------------- MODULE Sync -------------------------------
EXTENDS Naturals
CONSTANTS Features, RespectHit, ReadFirst, MarkGone, RejectPartial, RequireVerified,
          AliasGate, CheckAccount, FatalStops, SafePost, StrictReject
VARIABLES pc, x, peer
vars == <<pc,x,peer>>
\* peer：另一个来源（另一个作用域账本）对「同一目标曲目」的未结 pending 记录（抽象成布尔量）。
\* 跨来源门禁：对方还有未结 pending（结果未知）时，本来源绝不登记尝试、绝不发出写入
\* （状态断言 I6 + 三条动作断言 NoBeginUnderPeer / NoRecordUnderPeer / NoSendUnderPeer）。
\* 对方的 pending 可以在本来源发包之前的任何时刻出现（PeerRace，含历史双 pending 与并发扫描窗口），
\* 因此三道门禁都必须真的承重：删掉任意一处 ~peer.pending，TLC 必报违例。
\* cn.4: 11,12 -> QQ 51/700/2. A bridge effect is independent of its response.
Init == /\ pc="start"
        /\ x=[entry |-> "none", tries |-> 0, liked |-> FALSE, applied |-> 0,
              bad |-> FALSE, suspect |-> FALSE, wrong |-> FALSE, gone |-> FALSE,
              round |-> 1, alias |-> FALSE, pending |-> FALSE, read |-> FALSE,
              ref |-> 0, catalog |-> 51, original |-> 51, sent |-> FALSE, other |-> FALSE,
              source |-> TRUE, cancelledLiked |-> FALSE, plan |-> "new",
              outcome |-> "none", rejected |-> FALSE, permit |-> FALSE, prior |-> 0,
              misses |-> 0, win |-> FALSE, recovered |-> FALSE]
        /\ peer=[pending |-> FALSE]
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
\* cn.4 L3: 目标列表查无不再一次判死刑。confirmed -> checking（缓存观察期，
\* 不补写也不抑制）-> 连续两次可靠缺失（回读确认不在库）才 suppressed。
FirstMiss == /\ pc="persist" /\ MarkGone /\ x.entry="confirmed" /\ ~x.liked
            /\ pc'="dispatch"
            /\ x'=[x EXCEPT !.entry="checking", !.misses=1, !.win=FALSE]
\* 目标列表再次见到待复核或已抑制曲目：立即恢复 confirmed（不补写）。
CanSeeAgain == x.entry \in {"checking","suppressed"} /\ x.liked
SeenAgain == /\ pc="persist" /\ CanSeeAgain
            /\ pc'="dispatch"
            /\ x'=[x EXCEPT !.entry="confirmed", !.misses=0, !.win=FALSE, !.recovered=TRUE]
            \* 公平性引用（SF_vars(SeenAgain)）要求动作对全部变量都有约束，故这里显式带上 peer。
            /\ UNCHANGED peer
\* 观察期过后按 ID 独立回读：仍在库 -> 恢复 confirmed（列表只是缓存延迟）。
ReadbackHit == /\ pc="persist" /\ x.entry="checking" /\ ~x.liked /\ x.win
              /\ pc'="dispatch"
              /\ x'=[x EXCEPT !.entry="confirmed", !.liked=TRUE, !.gone=FALSE, !.misses=0, !.win=FALSE]
\* 回读失败不是「查无」：保持 checking，本轮零写入。
ReadbackFail == /\ pc="persist" /\ x.entry="checking" /\ ~x.liked /\ x.win
               /\ pc'="dispatch" /\ UNCHANGED x
\* 连续两次可靠缺失（misses 达到 2）且回读确认不在库：才转 suppressed。
SecondMiss == /\ pc="persist" /\ MarkGone /\ x.entry="checking" /\ ~x.liked /\ x.win /\ x.misses=1
             /\ pc'="dispatch"
             /\ x'=[x EXCEPT !.entry="suppressed", !.misses=@+1]
\* 本轮无状态迁移（含观察窗口内保持 checking）。
NoTransition == /\ pc="persist"
                /\ ~(MarkGone /\ x.entry="confirmed" /\ ~x.liked)
                /\ ~CanSeeAgain
                /\ ~(x.entry="checking" /\ ~x.liked /\ x.win)
                /\ pc'="dispatch" /\ UNCHANGED x
Skip == /\ x.plan \in {"skip","cancel"} /\ Go("dispatch","end")
Begin == /\ pc="dispatch" /\ x.plan="new" /\ ~(x.alias /\ AliasGate) /\ pc'="attempt"
         /\ ~peer.pending
         /\ x'=[x EXCEPT !.entry=IF x.alias THEN x.entry ELSE "pending", !.tries=0, !.outcome="none"]
CrashAfterBegin == "crash" \in Features /\ x.tries=0 /\ Go("attempt","end")
Recover == /\ pc="dispatch" /\ x.plan="recover" /\ pc'=(IF ReadFirst THEN "has" ELSE "miss") /\ x'=[x EXCEPT !.ref=x.original]
ReadFailed == Go("has","stop")
Has == /\ pc="has" /\ pc'=IF x.liked /\ RespectHit THEN "confirm" ELSE "miss"
       /\ x'=[x EXCEPT !.read=TRUE]
CanResend == ~x.alias /\ x.entry="pending" /\ x.tries<2 /\ (x.tries=0 \/ x.outcome="rejected")
Resend == /\ pc="miss" /\ pc'=(IF CanResend THEN "attempt" ELSE "end") /\ UNCHANGED x
\* 跨来源门禁在「登记尝试」与「发包」两处生效（代码里两处相邻：先复核账本再 recordAttempt + 写入）。
\* 重发路径（Resend: miss -> attempt）也必须过这道门禁：代码里重发前先复核跨来源账本再 recordAttempt，
\* 所以只删掉这里的 ~peer.pending 必须违例（NoRecordUnderPeer）。
RecordAttempt == /\ pc="attempt" /\ ~peer.pending /\ pc'="account"
                 /\ x'=[x EXCEPT !.tries=@+1, !.outcome="unknown", !.rejected=FALSE]
BridgeSwitch == /\ pc \in {"account","again"} /\ "switch" \in Features /\ ~x.wrong /\ ~x.other
                /\ pc'=pc /\ x'=[x EXCEPT !.wrong=TRUE]
NotSent == /\ pc \in {"account","token","again"} /\ pc'="reject" /\ x'=[x EXCEPT !.rejected=TRUE]
AddAccount == (~CheckAccount \/ ~x.wrong) /\ Go("account","token")
PlaybackSession == Go("token","again")
RecheckToken == (~CheckAccount \/ ~x.wrong) /\ Go("again","post")
Send == /\ pc="post" /\ ~peer.pending /\ pc'="inflight" /\ x'=[x EXCEPT !.sent=TRUE]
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
\* Allow one more snapshot after the second reliable miss (round 3) to observe a user re-add.
Again == /\ pc="end" /\ ~x.alias /\ ~x.bad /\ ~x.wrong /\ ~x.other /\ x.source
         /\ (x.round<3 \/ (x.round \in {3,4} /\ x.entry="suppressed"))
         /\ (x.round=1 \/ x.entry \in {"pending","suppressed","checking"})
\* 新一轮开始即表示缓存观察窗口已过（checking 条目本轮可以做独立回读）。
Restart == /\ Again /\ pc'="snapshot"
           /\ x'=[x EXCEPT !.round=@+1, !.pending=x.entry="pending", !.read=FALSE, !.sent=FALSE, !.permit=x.rejected, !.prior=x.tries,
                              !.win=(x.entry="checking")]
ChangeCatalog == /\ pc="snapshot" /\ x.pending /\ x.catalog=51 /\ ~x.alias /\ x.source
                 /\ pc'="snapshot" /\ x'=[x EXCEPT !.catalog=999]
UserRemove == /\ pc="snapshot" /\ x.liked /\ x.round=2
              /\ (x.entry="confirmed" \/ "lostRemove" \in Features)
              /\ pc'="snapshot" /\ x'=[x EXCEPT !.liked=FALSE, !.gone=TRUE]
CancelSource == /\ pc="snapshot" /\ x.round=2 /\ x.source /\ ~x.alias /\ pc'="snapshot"
                /\ x'=[x EXCEPT !.source=FALSE, !.cancelledLiked=x.liked]
\* 待复核或已抑制时，用户把目标曲目重新加回「我喜欢」：下次见到即恢复 confirmed。
UserReadd == /\ pc="snapshot" /\ x.entry \in {"checking","suppressed"} /\ ~x.liked /\ x.round>=2
            /\ pc'="snapshot" /\ x'=[x EXCEPT !.liked=TRUE, !.gone=FALSE]
AliasFirst == /\ pc="snapshot" /\ x.round=2 /\ ~x.alias /\ ~x.liked /\ x.source /\ x.catalog=51 /\ ~x.other
              /\ "alias" \in Features /\ pc'="snapshot" /\ x'=[x EXCEPT !.alias=TRUE]
ChangeLogin == /\ pc="snapshot" /\ x.round=2 /\ ~x.other /\ x.source /\ ~x.alias /\ x.catalog=51
               /\ pc'="snapshot" /\ x'=[x EXCEPT !.other=TRUE, !.entry="none", !.pending=FALSE,
                        !.gone=FALSE, !.liked=FALSE, !.tries=0, !.applied=0, !.outcome="none", !.rejected=FALSE, !.permit=FALSE, !.prior=0,
                        !.misses=0, !.win=FALSE]
Done == pc \in {"stop","end"} /\ UNCHANGED vars
Base == Source \/ Unverified \/ Verified \/ ProbeFails \/ Absent1001 \/ ReadPlaylist \/ NoSelection
     \/ ReadTarget \/ HardFailure \/ PartialN \/ PartialQQ \/ PartialSoda \/ EmptyObject \/ Classify \/ SearchUnique \/ SearchAmbiguous
     \/ Acquire \/ OpenLedger \/ RecheckTarget \/ RejectChanged \/ RecheckSource \/ Skip \/ Begin \/ CrashAfterBegin
     \/ FirstMiss \/ SeenAgain \/ ReadbackHit \/ ReadbackFail \/ SecondMiss \/ NoTransition \/ UserReadd
     \/ Recover \/ ReadFailed \/ Has \/ Resend \/ RecordAttempt \/ BridgeSwitch \/ AddAccount \/ RecheckToken
     \/ NotSent \/ AmbiguousError \/ PlaybackSession \/ Send \/ Apply \/ Refused \/ Drop \/ LoseResponse \/ MalformedAck \/ Ack \/ PostAuthFailure
     \/ PostChanged \/ PostOk \/ MarkRejected \/ Confirm \/ Restart \/ ChangeCatalog \/ UserRemove \/ CancelSource \/ AliasFirst \/ ChangeLogin \/ Done
\* 写协议进行中（尚未落定）：登记尝试 → 验号 → 发包 → 响应 → 结局。
WriteInFlight == pc \in {"attempt","account","token","again","post","inflight","response","after","reject"}
\* 本来源对同一目标曲目存在未结写入：账本 pending，或写协议在途。
Unsettled == x.entry="pending" \/ (WriteInFlight /\ x.tries>=1)
\* 另一来源对同一目标曲目出现未结 pending（历史遗留，或在本来源扫描之后、发包之前并发发布）：
\* 只要求本来源这一轮还没发过包（~x.sent），允许与本来源的未结状态共存——这正是修复前
\* 「两路各持自己的作用域锁、扫描与发布不原子」的真实交错，也是历史双 pending 的来源。
\* 若像旧版那样禁止共存（~Unsettled），Begin / RecordAttempt / Send 三处门禁都会空转：
\* 删掉 ~peer.pending 也 0 违例，重发路径的跨源保护就无从证明。
\* 实现侧由目标级锁（src/core/engine.ts 的 acquireScopeLock(scopeOf(['target-write', ...]))）把
\* 「跨源扫描 + 发布 pending + 写请求 + 写后结账」压成原子；门禁是锁内仍必须成立的第二道防线。
PeerRace == /\ ~peer.pending
            /\ ~x.sent
            /\ peer'=[peer EXCEPT !.pending=TRUE]
            /\ UNCHANGED <<pc,x>>
PeerSettle == /\ peer.pending
              /\ peer'=[peer EXCEPT !.pending=FALSE]
              /\ UNCHANGED <<pc,x>>
Next == (Base /\ UNCHANGED peer) \/ PeerRace \/ PeerSettle
\* 公平性：SeenAgain 必须最终被取到（否则 PeerBegin/PeerSettle 的自环会把恢复分支饿死）。
Spec == Init /\ [][Next]_vars /\ WF_vars(Next) /\ SF_vars(SeenAgain)
I1 == x.applied<=1
I2 == (x.pending /\ x.sent) => (x.read /\ x.ref=x.original)
I3 == /\ (~x.source /\ x.cancelledLiked /\ ~x.gone => x.liked)
      /\ (x.entry="suppressed" => ~x.sent)
      /\ (pc="dispatch" /\ x.gone => x.entry#"confirmed")
      \* checking 过渡态：首次查无只记 1 次缺失；连续两次可靠缺失才允许抑制。
      /\ (x.entry="checking" => x.misses=1)
      /\ (x.entry="suppressed" => x.misses>=2)
I4 == ~(x.bad /\ x.sent)
I5 == /\ ~x.suspect /\ ~(x.wrong /\ x.sent)
      /\ (x.other /\ pc="index" => x.entry="none" /\ ~x.pending)
\* 跨来源写后未知拦截：任意来源对同一目标曲目存在未结 pending/unknown 时，另一来源绝不发第二次写。
\* 状态断言：对方有未结 pending 时，本来源这一轮绝不能留下发包记录（I6）。
I6 == ~(peer.pending /\ x.sent)
\* 动作断言（三道门禁，缺一即违例）：登记新尝试、登记尝试（含重发路径）、发包都只能在对方没有未结 pending 时发生。
\* 变异验证：分别只删掉 Begin / RecordAttempt / Send 里的 ~peer.pending，TLC 必须报违例。
NoBeginUnderPeer == [][(pc="dispatch" /\ pc'="attempt") => ~peer.pending]_vars
NoRecordUnderPeer == [][(pc="attempt" /\ pc'="account") => ~peer.pending]_vars
NoSendUnderPeer == [][(pc="post" /\ pc'="inflight") => ~peer.pending]_vars
\* 恢复断言：目标曲目重新出现（liked）后，persist 步结束时绝不允许还停在 checking / suppressed
\* ——删除 SeenAgain 恢复分支（或把 CanSeeAgain 从 NoTransition 里放行）即违例。
I7 == (pc="dispatch" /\ x.liked) => (x.entry # "checking" /\ x.entry # "suppressed")
\* 恢复分支零写入：走过恢复分支的记录绝不带写入标记。
I8 == x.recovered => ~x.sent
\* 活性：观察期/已抑制的曲目一旦重新出现，必须最终恢复 confirmed（第四轮恢复也在其内）。
RecoveryLeadsTo == (pc="persist" /\ CanSeeAgain) ~> (x.entry="confirmed")
\* cn.4 README:190: first send after crash is not a retry. Ghost permit means
\* actual non-execution, never inferred from the on-disk label.
I2Contract == (x.pending /\ x.sent) => (~x.alias /\ (x.prior=0 \/ (x.prior=1 /\ x.permit)))
=============================================================================
