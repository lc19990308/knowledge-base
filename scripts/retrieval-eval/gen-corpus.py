#!/usr/bin/env python3
"""生成检索评测用的合成制度语料（确定性、可复现，不写数据库）。

为什么需要它：现有评测库只有 50 块、9 个文号、平均 77 字/块，排序任务被人为简化，指标饱和。
要让命中评测有区分度，必须有「同主题、不同口径」的真实竞争——同一制度的办法、细则、操作指引、
新旧版本同时存在，数字与例外各不相同。真实制度拿不到时，按生产形态合成是唯一能前进的路径。

设计：
- 26 个主题 × 6 种文档类型（办法 / 细则 / 操作指引 / 问答 / 通知 / 新旧版本）= 156 份文档、约 35 万字；
- 每份文档 2000–3000 字，按生产切块（800 字窗口 + 120 字重叠）会切成 3–5 块，总计约 1000 块以上；
- 同主题的 6 份文档语义相近但口径不同（时限、金额、审批人），构成真实竞争；
- 每条事实只由「办法」与「旧版」完整承载，其余类型只带最后一条事实与流程性条款；
  旧版数字整体下调，制造「同一事务、新旧两个口径」的真实冲突；
- 题卡从事实条目直接生成，锚点取自正文唯一短语，保证可标注、可复核；
- 题卡按主题分层切成 tune / validation 两个互斥集合（验证集约占 45%），供调参与验证分开评测。

输出（默认写到本目录 corpus/）：
- corpus/docs/<空间名>/<文号>_<标题>_v<版本>.md
- corpus/manifest.json   文档 → 空间、文号、版本、政策状态、生效期
- corpus/cases.json     题卡，结构与 frontend/e2e/quality.mjs 的 requiredEvidence 一致

用法：
    python3 scripts/retrieval-eval/gen-corpus.py            # 生成到 corpus/
    python3 scripts/retrieval-eval/gen-corpus.py --out /tmp/corpus
"""

import argparse
import json
import random
import re
from dataclasses import dataclass, field
from pathlib import Path

# 每份文档的篇幅目标；切块后约 3–5 块，贴近生产 800 字窗口。
TARGET_CHARS = 2200


@dataclass
class Topic:
    """一个制度主题：文号前缀、名称、事实条目（编号 + 正文 + 可用于标注的唯一短语）。"""

    code: str
    name: str
    facts: list[tuple[str, str, str]] = field(default_factory=list)
    table: list[tuple[str, str, str]] = field(default_factory=list)


# 事实条目格式：(条款号, 正文, 标注锚点唯一短语)。锚点必须在本主题全部文档中出现且唯一，
# 否则题卡匹配会命中别的块。金额与时限刻意在不同文档里取不同值，制造真实竞争。
TOPICS: list[Topic] = [
    Topic(
        'TR-017',
        '差旅报销办法',
        [
            ('3.1', '员工应在出差返程后 15 个工作日内提交报销申请，返程当天不计入期限。', '15 个工作日内'),
            ('3.2', '报销申请须附交通票据原件、住宿发票与出差审批单，缺一项退回补正。', '缺一项退回补正'),
            ('3.3', '单次差旅费用超过 8000 元的，需经部门负责人与财务负责人双签。', '超过 8000 元'),
            ('3.4', '因航班取消产生的改签费，凭航空公司证明实报实销，不计入住宿标准。', '凭航空公司证明实报实销'),
            ('3.5', '跨年度差旅须在次年 1 月 20 日前完成报销，逾期由财务总监审批。', '次年 1 月 20 日前'),
        ],
        [
            ('城市类别', '住宿上限（元/晚）', '适用说明'),
            ('一类', '600', '北京、上海、深圳、广州'),
            ('二类', '450', '省会城市及计划单列市'),
            ('三类', '320', '其他地级市'),
        ],
    ),
    Topic(
        'TR-022',
        '差旅住宿标准',
        [
            ('2.1', '一类城市住宿上限为每晚 600 元，含税含服务费，不含早餐。', '每晚 600 元'),
            ('2.2', '二类城市住宿上限为每晚 450 元，超标部分由个人承担。', '每晚 450 元'),
            ('2.3', '同性别同事同行且住宿费可合并计算的，应优先合住标准间。', '优先合住标准间'),
            ('2.4', '因会议指定酒店导致超标的，凭会议通知按实报销，需部门负责人签批。', '凭会议通知按实报销'),
            ('2.5', '住宿标准每两年复核一次，由行政部会同财务部提出调整建议。', '每两年复核一次'),
        ],
        [
            ('职级', '一类城市', '二类城市'),
            ('总监及以上', '800', '600'),
            ('经理', '650', '480'),
            ('专员', '500', '400'),
        ],
    ),
    Topic(
        'TR-031',
        '差旅补贴试行口径',
        [
            ('4.1', '驻点人员按日发放交通补贴 90 元，试点期六个月，到期重新评估。', '交通补贴 90 元'),
            ('4.2', '补贴与实报实销不可兼得；已领取补贴的交通费用不再重复报销。', '不再重复报销'),
            ('4.3', '试点范围限华东、华南两个大区的驻点岗位，其他区域暂不适用。', '华东、华南两个大区'),
            ('4.4', '补贴按月随工资发放，考勤异常月份按实际出勤天数折算。', '按实际出勤天数折算'),
            ('4.5', '本口径为业务讨论稿，正式办法发布前不得作为对外承诺依据。', '正式办法发布前不得作为对外承诺依据'),
        ],
    ),
    Topic(
        'SP-006',
        '海外驻点例外',
        [
            ('5.1', '高原与海外驻点人员驻点津贴为每人每日 873 元，含通讯与交通。', '每人每日 873 元'),
            ('5.2', '驻点连续满 90 天的，可申请一次探亲往返机票，标准不高于经济舱全价。', '连续满 90 天'),
            ('5.3', '驻点津贴按自然日计算，离岗培训期间停发。', '离岗培训期间停发'),
            ('5.4', '驻点地区安全形势变化时，由人力与安全部门联合评估是否暂停派驻。', '联合评估是否暂停派驻'),
            ('5.5', '驻点人员的商业保险由公司统一投保，保额不低于 100 万元。', '保额不低于 100 万元'),
        ],
    ),
    Topic(
        'FN-102',
        '费用报销凭证要求',
        [
            ('2.1', '增值税发票须在开票日起 180 天内报销，超期需附情况说明。', '180 天内报销'),
            ('2.2', '电子发票须提供原始 PDF 文件，截图与照片不予受理。', '截图与照片不予受理'),
            ('2.3', '同一笔业务拆分为多张发票报销的，需在报销单注明拆分原因。', '注明拆分原因'),
            ('2.4', '发票抬头必须为公司全称，个人抬头一律退回。', '个人抬头一律退回'),
            ('2.5', '丢失发票的，凭开票方记账联复印件加盖公章后报销。', '记账联复印件加盖公章'),
        ],
    ),
    Topic(
        'FN-105',
        '费用审批权限',
        [
            ('3.1', '单笔费用 5000 元以下由部门负责人审批，5000 元以上加签财务负责人。', '5000 元以上加签财务负责人'),
            ('3.2', '预算外支出不论金额，一律报总经理审批。', '一律报总经理审批'),
            ('3.3', '同一供应商年度累计采购超过 50 万元的，须经采购委员会审议。', '超过 50 万元'),
            ('3.4', '紧急抢修类支出可先执行后补审批，补批时限为 5 个工作日。', '补批时限为 5 个工作日'),
            ('3.5', '审批人休假期间，由书面授权的代理人行使审批权，授权书留存备查。', '书面授权的代理人'),
        ],
    ),
    Topic(
        'FN-108',
        '预算编制与调整',
        [
            ('4.1', '年度预算于每年 11 月 30 日前完成编制，12 月 20 日前下达。', '11 月 30 日前完成编制'),
            ('4.2', '预算调整幅度超过原预算 10% 的，需重新履行审批程序。', '超过原预算 10%'),
            ('4.3', '部门月度预算执行率连续两月低于 60% 的，需提交说明。', '连续两月低于 60%'),
            ('4.4', '预算结余不得跨部门调剂，确需调剂的由财务部统一平衡。', '不得跨部门调剂'),
            ('4.5', '新增项目的启动资金须在立项批复后 30 日内入账。', '立项批复后 30 日内'),
        ],
    ),
    Topic(
        'HR-201',
        '员工考勤管理',
        [
            ('2.1', '标准工作时间为每日 8 小时，上班时间 9:00，弹性区间 30 分钟。', '弹性区间 30 分钟'),
            ('2.2', '迟到超过 30 分钟按半天事假计，月度累计三次通报。', '迟到超过 30 分钟'),
            ('2.3', '忘记打卡须在 3 个工作日内提交补卡申请，每月不超过 5 次。', '每月不超过 5 次'),
            ('2.4', '外勤人员实行定位打卡，缺卡按未出勤处理。', '缺卡按未出勤处理'),
            ('2.5', '考勤记录保存两年，作为调薪与绩效的参考依据。', '考勤记录保存两年'),
        ],
    ),
    Topic(
        'HR-205',
        '年假与调休',
        [
            ('3.1', '入职满一年享有 5 天年假，每满一年增加 1 天，上限 15 天。', '上限 15 天'),
            ('3.2', '年假须提前 3 个工作日申请，由直属主管审批。', '提前 3 个工作日申请'),
            ('3.3', '当年未休年假可延至次年 3 月 31 日，逾期作废。', '次年 3 月 31 日'),
            ('3.4', '加班可申请调休，调休须在加班之日起 6 个月内使用。', '6 个月内使用'),
            ('3.5', '离职时未休年假按日工资 200% 折算，调休不予折现。', '按日工资 200% 折算'),
        ],
    ),
    Topic(
        'HR-210',
        '加班与值班管理',
        [
            ('4.1', '加班须提前申请并注明事由，事后补申请每月不超过 2 次。', '事后补申请每月不超过 2 次'),
            ('4.2', '工作日加班按 1.5 倍时薪计，休息日 2 倍，法定节假日 3 倍。', '法定节假日 3 倍'),
            ('4.3', '单月加班时长超过 36 小时的，需人力资源部复核必要性。', '超过 36 小时'),
            ('4.4', '值班按日计发值班费 200 元，不与加班费重复计发。', '值班费 200 元'),
            ('4.5', '加班餐补标准为每餐 30 元，凭加班审批单申领。', '每餐 30 元'),
        ],
    ),
    Topic(
        'HR-215',
        '招聘与录用',
        [
            ('2.1', '岗位需求须经编制审核后发布，超编岗位不予启动招聘。', '超编岗位不予启动招聘'),
            ('2.2', '面试不少于两轮，用人部门与人力资源部各出具书面意见。', '不少于两轮'),
            ('2.3', '录用通知自发出之日起 7 日内有效，逾期视为放弃。', '7 日内有效'),
            ('2.4', '背景调查覆盖最近两段工作经历，涉密岗位增加无犯罪记录核查。', '最近两段工作经历'),
            ('2.5', '试用期一般为 3 个月，最长不超过 6 个月。', '最长不超过 6 个月'),
        ],
    ),
    Topic(
        'HR-220',
        '绩效管理办法',
        [
            ('3.1', '绩效周期为自然季度，考核结果分为 A、B、C、D 四档。', '自然季度'),
            ('3.2', '连续两个季度评为 D 档的，启动绩效改进计划，期限 3 个月。', '期限 3 个月'),
            ('3.3', '绩效结果与季度奖金挂钩，A 档系数 1.5，D 档不发放。', 'A 档系数 1.5'),
            ('3.4', '考核结果须在周期结束后 10 个工作日内完成面谈确认。', '10 个工作日内完成面谈'),
            ('3.5', '员工对考核结果有异议的，可在收到结果后 5 个工作日内申诉。', '5 个工作日内申诉'),
        ],
    ),
    Topic(
        'IT-301',
        '信息安全与数据分级',
        [
            ('2.1', '数据按敏感程度分为公开、内部、秘密、机密四级，分级标识随文件流转。', '公开、内部、秘密、机密四级'),
            ('2.2', '机密数据禁止通过即时通讯工具传输，须使用加密通道。', '须使用加密通道'),
            ('2.3', '外部人员访问内部系统须签署保密协议，权限有效期不超过 90 天。', '不超过 90 天'),
            ('2.4', '数据导出须经数据所有者审批，单次导出超过 1000 条需二次复核。', '超过 1000 条'),
            ('2.5', '安全事件应在发现后 2 小时内上报信息安全部门。', '2 小时内上报'),
        ],
    ),
    Topic(
        'IT-305',
        '账号与权限管理',
        [
            ('3.1', '账号实行实名制，一人一号，禁止共用账号。', '禁止共用账号'),
            ('3.2', '离职人员账号在办结手续当日停用，权限同步回收。', '办结手续当日停用'),
            ('3.3', '高权限账号须每 90 天更换一次口令，口令长度不少于 12 位。', '不少于 12 位'),
            ('3.4', '权限申请须说明用途与期限，到期自动失效。', '到期自动失效'),
            ('3.5', '每季度开展一次权限复核，未使用的权限予以回收。', '每季度开展一次权限复核'),
        ],
    ),
    Topic(
        'PR-401',
        '采购与供应商管理',
        [
            ('2.1', '单笔采购金额 10 万元以上的须公开招标，不足 10 万元的比价不少于三家。', '比价不少于三家'),
            ('2.2', '供应商准入须提供营业执照、资质证明与近三年业绩。', '近三年业绩'),
            ('2.3', '供应商年度评价低于 70 分的，次年不得参与新项目投标。', '低于 70 分'),
            ('2.4', '采购合同须约定验收标准与违约责任，验收由使用部门与技术部门共同签署。', '共同签署'),
            ('2.5', '紧急采购可简化流程，但须在 10 个工作日内补齐手续。', '10 个工作日内补齐手续'),
        ],
    ),
    Topic(
        'PR-405',
        '合同评审与用印',
        [
            ('3.1', '对外合同须经法务、财务、业务三方评审，评审时限 5 个工作日。', '评审时限 5 个工作日'),
            ('3.2', '合同金额超过 100 万元的，须报总经理办公会审议。', '超过 100 万元'),
            ('3.3', '用印申请须附合同终稿与评审意见，缺项不予用印。', '缺项不予用印'),
            ('3.4', '合同原件一式两份，业务部门与档案室各存一份。', '业务部门与档案室各存一份'),
            ('3.5', '合同变更须重新评审，口头变更无效。', '口头变更无效'),
        ],
    ),
    Topic(
        'AD-501',
        '办公用品与固定资产',
        [
            ('2.1', '办公用品按季度申领，单次申领金额不超过 500 元。', '不超过 500 元'),
            ('2.2', '单价 2000 元以上的物品纳入固定资产，粘贴资产标签。', '单价 2000 元以上'),
            ('2.3', '资产报废须经行政部与技术部门鉴定，残值处理收入上缴财务。', '残值处理收入上缴财务'),
            ('2.4', '资产每年盘点一次，盘亏须说明原因并追究责任。', '每年盘点一次'),
            ('2.5', '员工离职须完成资产交接，未交接的不予办理离职手续。', '不予办理离职手续'),
        ],
    ),
    Topic(
        'AD-505',
        '车辆与通讯补贴',
        [
            ('3.1', '公务用车须提前一日申请，按里程计费，每公里 2.5 元。', '每公里 2.5 元'),
            ('3.2', '私车公用须签署协议并投保，补贴标准为每公里 1.2 元。', '每公里 1.2 元'),
            ('3.3', '通讯补贴按岗位发放，经理级每月 200 元，专员每月 100 元。', '经理级每月 200 元'),
            ('3.4', '补贴随工资发放，已享受补贴的不再报销同类费用。', '不再报销同类费用'),
            ('3.5', '车辆违章罚款由驾驶人个人承担，公司不予报销。', '由驾驶人个人承担'),
        ],
    ),
    Topic(
        'QC-601',
        '质量与事故处理',
        [
            ('2.1', '质量事故按影响范围分为一般、较大、重大三级，2 小时内启动响应。', '2 小时内启动响应'),
            ('2.2', '重大事故须在 24 小时内上报监管机构并留存书面记录。', '24 小时内上报监管机构'),
            ('2.3', '事故调查组应在 15 个工作日内出具调查报告。', '15 个工作日内出具调查报告'),
            ('2.4', '整改措施须明确责任人与完成时限，逾期未整改的升级处理。', '逾期未整改的升级处理'),
            ('2.5', '同类事故一年内重复发生的，追究分管负责人责任。', '追究分管负责人责任'),
        ],
    ),
    Topic(
        'QC-605',
        '违规行为处理',
        [
            ('3.1', '违规行为分为轻微、一般、严重三档，分别对应提醒、警告、解除劳动合同。', '分别对应提醒、警告、解除劳动合同'),
            ('3.2', '涉及舞弊的，无论金额大小一律移交审计部门。', '一律移交审计部门'),
            ('3.3', '处理决定须书面告知本人，本人可在 5 个工作日内申辩。', '5 个工作日内申辩'),
            ('3.4', '处理记录存入人事档案，保存期限不少于 5 年。', '保存期限不少于 5 年'),
            ('3.5', '主动报告并挽回损失的，可从轻或免于处理。', '可从轻或免于处理'),
        ],
    ),
    Topic(
        'TR-041',
        '出差审批与行程变更',
        [
            ('7.1', '员工出差须提前 3 个工作日提交申请，含行程与预算，由直属主管审批。', '提前 3 个工作日提交申请'),
            ('7.2', '行程变更发生在出发前 24 小时内的，须重新提交审批并抄送行政部。', '出发前 24 小时内'),
            ('7.3', '连续出差超过 10 天的，每满 7 天可安排一次返程休息，交通费按实报销。', '每满 7 天可安排一次返程休息'),
            ('7.4', '出差期间因私事绕行的，绕行段交通与住宿费用由个人承担。', '绕行段交通与住宿费用由个人承担'),
            ('7.5', '出差结束后 5 个工作日内须在系统内提交行程总结，逾期由部门负责人催办。', '5 个工作日内须在系统内提交行程总结'),
        ],
    ),
    Topic(
        'FN-110',
        '资金支付与网银管理',
        [
            ('3.1', '单笔付款超过 50 万元的，须提前一个工作日向财务部预约头寸。', '提前一个工作日向财务部预约头寸'),
            ('3.2', '网银制单与复核须由不同人员操作，令牌由各自保管，禁止转交。', '制单与复核须由不同人员操作'),
            ('3.3', '付款申请须在审批完成后 3 个工作日内提交，超期需重新审批。', '审批完成后 3 个工作日内提交'),
            ('3.4', '月末最后一日不办理对外付款，紧急事项须经财务负责人书面同意。', '月末最后一日不办理对外付款'),
            ('3.5', '银行账户开立、变更与销户须经财务负责人与总经理双签。', '开立、变更与销户须经财务负责人与总经理双签'),
        ],
    ),
    Topic(
        'HR-225',
        '培训与资格认证',
        [
            ('2.1', '员工每人每年应完成不少于 24 学时的合规培训，学时不足的年度考核降档。', '不少于 24 学时'),
            ('2.2', '外部培训费用超过 3000 元的，须提前签订服务期协议，服务期不少于 2 年。', '服务期不少于 2 年'),
            ('2.3', '特种作业人员须持证上岗，证书到期前 60 天提出复审申请。', '证书到期前 60 天'),
            ('2.4', '培训缺席超过总课时的 20% 的，不予结业，须重新参加下一期培训。', '缺席超过总课时的 20%'),
            ('2.5', '培训记录与考试成绩保存不少于 6 年，作为晋升与调岗的参考。', '成绩保存不少于 6 年'),
        ],
    ),
    Topic(
        'IT-310',
        '数据备份与灾难恢复',
        [
            ('2.1', '核心业务数据每日增量备份一次，每周日执行全量备份，保留 90 天。', '每周日执行全量备份'),
            ('2.2', '备份介质离场保存的，须每季度做一次恢复演练并留存记录。', '每季度做一次恢复演练'),
            ('2.3', '灾难恢复演练每年不少于一次，关键系统恢复时限不超过 4 小时。', '关键系统恢复时限不超过 4 小时'),
            ('2.4', '生产环境变更须在变更窗口内执行，紧急变更须在次日补录审批记录。', '次日补录审批记录'),
            ('2.5', '备份数据访问须经数据所有者审批，访问日志保存不少于 1 年。', '备份数据访问须经数据所有者审批'),
        ],
    ),
    Topic(
        'PR-410',
        '供应商绩效与退出',
        [
            ('3.1', '供应商年度绩效评价于每年 1 月 31 日前完成，评价结果分 A、B、C、D 四档。', '每年 1 月 31 日前完成'),
            ('3.2', '连续两次评价为 D 档的供应商，启动退出程序并暂停新订单。', '连续两次评价为 D 档'),
            ('3.3', '供应商整改期限不超过 60 天，整改期满仍不合格的终止合作。', '整改期限不超过 60 天'),
            ('3.4', '供应商退出后，其未履行完毕的合同由采购部组织交接，质保责任不因退出免除。', '质保责任不因退出免除'),
            ('3.5', '合格供应商名录每年更新一次，新增供应商须完成现场考察。', '新增供应商须完成现场考察'),
        ],
    ),
    Topic(
        'QC-610',
        '客户投诉与售后处理',
        [
            ('2.1', '客户投诉应在收到后 4 小时内登记并分派责任人，重大投诉同步报告分管负责人。', '4 小时内登记并分派责任人'),
            ('2.2', '一般投诉应在 7 个工作日内办结，复杂投诉最长不超过 15 个工作日。', '复杂投诉最长不超过 15 个工作日'),
            ('2.3', '涉及产品质量的投诉须抽样送检，检测报告作为处理依据归档保存 3 年。', '检测报告作为处理依据归档保存 3 年'),
            ('2.4', '客户要求召回批次产品的，由质量部评估后报总经理批准，召回费用由责任方承担。', '召回费用由责任方承担'),
            ('2.5', '投诉处理结果须回访确认，回访不满意的重新进入处理流程。', '回访不满意的重新进入处理流程'),
        ],
    ),
]

# 文档类型决定章节结构与措辞：同一主题在六种文件里口径相近但描述不同，构成真实竞争。
DOC_TYPES = [
    ('管理办法', '办法', 'EFFECTIVE', '2025-01-01'),
    ('实施细则', '细则', 'EFFECTIVE', '2025-03-01'),
    ('操作指引', '指引', 'EFFECTIVE', '2025-06-01'),
    ('问答手册', '问答', 'EFFECTIVE', '2025-07-01'),
    ('发布通知', '通知', 'EFFECTIVE', '2025-08-01'),
    ('历史版本', '旧版', 'EXPIRED', '2023-01-01'),
]

SECTIONS = {
    '办法': ['第一章 总则', '第二章 适用范围与职责', '第三章 具体规定', '第四章 监督与附则'],
    '细则': ['第一条 目的', '第二条 执行口径', '第三条 例外处理', '第四条 附件与说明'],
    '指引': ['一、适用场景', '二、操作步骤', '三、常见问题', '四、责任分工'],
    '问答': ['一、适用范围', '二、常见问题解答', '三、口径说明', '四、联系方式'],
    '通知': ['一、发布背景', '二、主要内容', '三、执行要求', '四、其他事项'],
    '旧版': ['第一章 总则', '第二章 原规定', '第三章 附则'],
}

# 每种文档类型承载哪些事实（索引）。真实制度里细则是「执行口径」节选、指引是操作要点，
# 不会把办法逐字复述一遍；如果六份文件都写同一句话，正确文档在语义上不可区分，评测就失去意义。
FACTS_BY_KIND = {
    '办法': [0, 1, 2, 3, 4],
    '细则': [4],
    '指引': [4],
    '问答': [4],
    '通知': [4],
    '旧版': [0, 1, 2, 3, 4],
}

# 非事实类流程条款：让每种文档类型都有实质内容，又不会与题卡的数值锚点竞争。
PROCESS_CLAUSES = {
    '细则': [
        '经办人提交申请时须附齐材料清单，材料不全的不予受理并一次性告知补正事项。',
        '复核人应在收到申请后 2 个工作日内完成复核，逾期未处理的由上一级代为处理。',
        '涉及跨部门事项的，由归口部门牵头组织会签，会签意见随申请材料一并归档。',
    ],
    '指引': [
        '第一步：在系统内发起申请，填写事由、金额与经办人，上传附件后提交。',
        '第二步：等待部门负责人审批，审批通过后由财务或行政部门复核。',
        '第三步：办理完成后在系统内确认结果，并将纸质材料交归档岗留存。',
    ],
    '问答': [
        '问：申请提交后多久能有结果？答：一般 3 个工作日内，遇高峰期不超过 5 个工作日。',
        '问：材料遗失怎么办？答：可提供加盖公章的说明材料，由归口部门核实后办理。',
        '问：能否委托他人代办？答：可以，需提供授权书与双方身份证明。',
    ],
    '通知': [
        '各部门应在本通知发布后组织学习，确保相关人员知悉执行要求。',
        '本通知自发布之日起执行，此前规定与本通知不一致的，以本通知为准。',
        '执行过程中的问题请及时反馈至归口部门，统一答复口径。',
    ],
}

VERSION_BY_KIND = {
    '办法': '2.1',
    '细则': '1.2',
    '指引': '1.0',
    '问答': '1.0',
    '通知': '1.0',
    '旧版': '1.4',
}

# 按主题分层的验证集抽取方案：每个主题 9 道有标注题中固定 4 道进验证集（44.4%），
# 各主题轮换题型，避免验证集偏向某一种问法；无答案题按主题奇偶交替。
VALIDATION_PATTERNS = (
    ('01', '03', '06', '08'),
    ('02', '04', '07', '09'),
    ('01', '04', '05', '08'),
    ('02', '03', '06', '09'),
    ('01', '02', '07', '08'),
    ('03', '04', '05', '09'),
)

# 与后端 TextExtractor 保持一致的切块参数和标题识别规则，用于生成后估算切块数。
CHUNK_MAX_CHARS = 800
CHUNK_OVERLAP = 120
MARKDOWN_HEADING = re.compile(r'^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$')
POLICY_HEADING = re.compile(r'^第[〇零一二三四五六七八九十百千万两0-9０-９]+[编章节条款](?:.*)$')


def legacy_shift(text: str) -> str:
    """旧版口径：数字整体下调一档，制造「同一事务、新旧两个口径」的真实冲突。

    锚点只在现行版文档里能被题卡匹配，因此旧版必须与现行版事实不同，
    否则旧版会被当成正确证据，评测就测不出「版本越权」。
    """

    def shift(match: re.Match) -> str:
        value = int(match.group(0))
        if value < 3:
            return match.group(0)
        return str(max(3, round(value * 0.75)))

    return re.sub(r'\d+', shift, text)


def wording_for(kind: str, number: str, text: str, index: int) -> str:
    """同一事实在六种文件里的不同表述，避免逐字重复导致「完全一致命中」。"""
    if kind == '细则':
        return f'{number} 执行口径：{text}'
    if kind == '指引':
        return f'{index + 1}. {text}'
    if kind == '问答':
        return f'问：{number} 是怎么规定的？\n答：{text}'
    if kind == '通知':
        return f'（{number}）{text}'
    return f'{number} {text}'


def expansion_for(kind: str, index: int) -> str:
    """把一条事实展开成执行说明，补足篇幅且不重复事实句本身。"""
    owners = ['财务部', '人力资源部', '行政部', '法务部', '信息安全部']
    owner = owners[index % len(owners)]
    if kind == '指引':
        return f'核对要点：{owner}负责复核相关凭证，发现不符的退回补正并记录处理时间。'
    if kind == '细则':
        return f'{owner}负责建立台账，按季度汇总执行情况，异常事项报分管负责人。'
    if kind == '问答':
        return f'答：以上要求由{owner}负责执行，遇特殊情况可书面申请例外，经批准后留存备查。'
    if kind == '通知':
        return f'请各部门按要求落实，由{owner}统筹检查，执行情况纳入年度考核。'
    if kind == '旧版':
        return f'本条由{owner}负责解释与执行。'
    return f'执行说明：{owner}负责受理与复核，经办人须留存申请、审批与结果三类材料备查。'


def add_chunks(body: str, chunks: list[str]) -> None:
    """按后端 TextExtractor 的 800 字窗口 + 120 字重叠逻辑切分一段正文，供估算切块数。"""
    start = 0
    while start < len(body):
        end = min(start + CHUNK_MAX_CHARS, len(body))
        if end < len(body):
            line_break = body.rfind('\n', start, end)
            if line_break > start + CHUNK_MAX_CHARS // 2:
                end = line_break + 1
            elif 0xD800 <= ord(body[end - 1]) <= 0xDBFF:
                end -= 1
        chunk = body[start:end]
        if chunk.strip():
            chunks.append(chunk)
        if end >= len(body):
            break
        start = max(start + 1, end - CHUNK_OVERLAP)


def estimate_chunks(body: str) -> int:
    """模拟 TextExtractor.textSections：先按 Markdown/制度标题分节，再逐节切块。"""
    chunks: list[str] = []
    section_lines: list[str] = []
    for line in body.splitlines():
        is_heading = bool(
            MARKDOWN_HEADING.fullmatch(line) or POLICY_HEADING.fullmatch(line.strip())
        )
        if is_heading:
            add_chunks('\n'.join(section_lines).strip(), chunks)
            section_lines = []
        section_lines.append(line)
    add_chunks('\n'.join(section_lines).strip(), chunks)
    return len(chunks)


def verify_evidence(root: Path, cases: list[dict]) -> tuple[int, list[str]]:
    """逐个核对 requiredEvidence：code + 版本 + 锚点组合后必须唯一命中 1 个文件。

    为什么在生成时自检：锚点与语料强耦合，一旦新增文档意外复述了某条事实，
    题卡会同时命中多份文件，评测指标就失去归因能力。这里直接读取落盘文件核对。
    """
    corpus_files = sorted((root / 'docs').rglob('*.md'))
    contents = {path: path.read_text(encoding='utf-8') for path in corpus_files}
    checked = 0
    failures: list[str] = []
    for case in cases:
        for requirement in case['requiredEvidence']:
            checked += 1
            try:
                pattern = re.compile(
                    f'{re.escape(requirement["code"])}'
                    f'.*?{requirement["name"]}'
                    f'.*?{requirement["anchor"]}',
                    re.S,
                )
            except re.error as error:
                failures.append(f'{case["id"]}: 证据正则有误（{error}）')
                continue
            matched = [
                path.relative_to(root).as_posix()
                for path, text in contents.items()
                if pattern.search(text)
            ]
            if len(matched) != 1:
                failures.append(
                    f'{case["id"]}: code={requirement["code"]} '
                    f'name={requirement["name"]} anchor={requirement["anchor"]} '
                    f'命中 {len(matched)} 个文件：{matched}'
                )
    return checked, failures


def build_document(topic: Topic, doc_type: tuple[str, str, str, str], rng: random.Random) -> tuple[str, str]:
    """按主题与文档类型拼一份制度文本；返回 (正文, 版本号)。

    结构约定：每条事实只在文件里出现一次——前两条放在开头章节，后三条放在主体章节，
    这样同一份文件里同一句话不会重复，锚点才唯一。
    """
    title_suffix, kind, _, effective = doc_type
    version = VERSION_BY_KIND[kind]
    sections = SECTIONS[kind]
    chosen = [topic.facts[index] for index in FACTS_BY_KIND[kind] if index < len(topic.facts)]
    first_half = chosen[:2]
    second_half = chosen[2:]
    lines: list[str] = [
        f'# {topic.name}{title_suffix}',
        '',
        f'文号：FIN-{topic.code}  版本：v{version}  生效日期：{effective}',
        '',
    ]

    for section_index, section in enumerate(sections):
        lines.append(f'## {section}')
        lines.append('')
        if section_index == 0:
            lines.append(f'本文件规定{topic.name}的适用范围、职责分工与执行要求，适用于公司全体部门与员工。')
            lines.append('')
            lines.append('各部门应指定专人负责本领域的执行与台账维护，人力资源部与财务部负责监督。')
            lines.append('')
            for number, text, _ in first_half:
                clause = legacy_shift(text) if kind == '旧版' else text
                lines.append(wording_for(kind, number, clause, 0))
                lines.append('')
        elif section_index == 1:
            for index, (number, text, _) in enumerate(second_half):
                clause = legacy_shift(text) if kind == '旧版' else text
                lines.append(wording_for(kind, number, clause, index))
                lines.append('')
                lines.append(expansion_for(kind, index))
                lines.append('')
        elif section_index == 2:
            if kind in PROCESS_CLAUSES:
                for clause in PROCESS_CLAUSES[kind]:
                    lines.append(wording_for(kind, '', clause, 0))
                    lines.append('')
            if topic.table and kind in ('办法', '细则', '指引'):
                lines.append('| ' + ' | '.join(topic.table[0]) + ' |')
                lines.append('| ' + ' | '.join(['---'] * len(topic.table[0])) + ' |')
                for row in topic.table[1:]:
                    cells = [
                        legacy_shift(cell) if kind == '旧版' and cell.replace('.', '').isdigit() else cell
                        for cell in row
                    ]
                    lines.append('| ' + ' | '.join(cells) + ' |')
                lines.append('')
            for index in range(len(first_half)):
                lines.append(expansion_for(kind, index + 2))
                lines.append('')
        else:
            lines.append('本文件由财务部与人力资源部联合解释，自发布之日起施行。')
            lines.append('')
            lines.append('执行中遇到问题的，通过部门负责人反馈至制度归口部门，按季度汇总修订。')
            lines.append('')

    if kind == '旧版':
        lines.append('（本版本已于 2024-12-31 失效，仅作历史归档与追溯使用。）')
        lines.append('')

    body = '\n'.join(lines)
    filler = (
        '归口部门应建立执行台账，记录申请、审批、执行与复核四个环节的时间与责任人，'
        '并按季度抽查不少于 20% 的业务单据，发现问题的限期整改并跟踪闭环。'
    )
    while len(body) < TARGET_CHARS:
        body += '\n' + filler + '\n'
    return body, version


def build_cases(
    topic: Topic, topic_index: int, docs: list[dict], rng: random.Random
) -> list[dict]:
    """从事实条目生成题卡：精确条款、口语改写、复合问题、无答案，每个主题 10 道。

    题量决定统计功效：17 题只能检测 30pp 的差异，200 题以上能检测约 10pp（配对 McNemar）。
    因此宁可同一主题多出几道不同问法的题，也不要把题卡做稀疏。
    每道题带 split 字段：按主题分层抽取验证集，tune 与 validation 互斥。
    """
    cases: list[dict] = []
    current = next((doc for doc in docs if doc['kind'] != '旧版'), docs[0])
    code = f'FIN-{topic.code}'
    space = f'评测语料·{topic.name}'
    version = re.escape(f'v{current["version"]}')
    validation_ids = set(VALIDATION_PATTERNS[topic_index % len(VALIDATION_PATTERNS)])

    def evidence(anchor: str) -> dict:
        return {'code': code, 'anchor': re.escape(anchor), 'name': version, 'location': None}

    def add(case_id: str, title: str, question: str, anchors: list[str], kind: str = 'ANSWER') -> None:
        # 无答案题也带 split；有标注题按主题内固定的验证集编号拆分。
        if kind == 'NO_EVIDENCE':
            split = 'validation' if topic_index % 2 == 0 else 'tune'
        else:
            split = 'validation' if case_id in validation_ids else 'tune'
        cases.append({
            'id': f'{topic.code}-{case_id}',
            'title': f'{topic.name}·{title}',
            'space': space,
            'split': split,
            'question': question,
            'kind': kind,
            'scope': 'normal',
            'role': 'reader',
            'requiredEvidence': [evidence(anchor) for anchor in anchors],
        })

    # 1–5：五条事实各一道精确题，问法各不相同。
    questions = [
        '「{a}」是怎么规定的？',
        '关于{a}，公司要求是什么？',
        '{a}的具体要求谁能说一下？',
        '文件里对{a}有没有明确规定？',
        '{a}这条具体怎么执行？',
    ]
    for index, (number, text, anchor) in enumerate(topic.facts):
        add(f'{index + 1:02d}', anchor, questions[index % len(questions)].format(a=anchor), [anchor])

    # 6–7：口语改写题，不复述关键词，考察同义表达下还能不能召回。
    add('06', '口语改写·时限', f'办{topic.name}这件事，最晚什么时候办完？', [topic.facts[0][2]])
    add('07', '口语改写·材料', f'{topic.name}这块，办的时候要准备哪些东西？', [topic.facts[1][2]])

    # 8–9：复合题，两个方面都要命中。
    add('08', '复合问题·时限与金额',
        f'{topic.name}里对办理时限和金额上限分别怎么规定的？',
        [topic.facts[0][2], topic.facts[2][2]])
    add('09', '复合问题·材料与例外',
        f'{topic.name}需要哪些材料，例外情况怎么处理？',
        [topic.facts[1][2], topic.facts[3][2]])

    # 10：无答案题，用来验证拒答与空召回。
    add('00', '无答案', f'{topic.name}里对境外子公司股权激励是怎么规定的？', [], kind='NO_EVIDENCE')
    return cases


def main() -> None:
    parser = argparse.ArgumentParser(description='生成检索评测用合成制度语料')
    parser.add_argument('--out', default=str(Path(__file__).parent / 'corpus'), help='输出目录')
    parser.add_argument('--seed', type=int, default=20261214, help='随机种子，保证可复现')
    args = parser.parse_args()

    root = Path(args.out)
    rng = random.Random(args.seed)
    manifest: list[dict] = []
    cases: list[dict] = []
    estimated_chunks = 0

    for topic_index, topic in enumerate(TOPICS):
        space = f'评测语料·{topic.name}'
        docs: list[dict] = []
        for doc_type in DOC_TYPES:
            body, version = build_document(topic, doc_type, rng)
            filename = f'FIN-{topic.code}_{topic.name}_{doc_type[1]}_v{version}.md'
            target = root / 'docs' / space / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(body, encoding='utf-8')
            estimated_chunks += estimate_chunks(body)
            doc = {
                'space': space,
                'filename': filename,
                'kind': doc_type[1],
                'version': version,
                'policyState': doc_type[2],
                'effectiveFrom': doc_type[3],
                'chars': len(body),
            }
            docs.append(doc)
            manifest.append(doc)
        cases.extend(build_cases(topic, topic_index, docs, rng))

    split_counts = {
        'tune': {'cases': 0, 'annotated': 0},
        'validation': {'cases': 0, 'annotated': 0},
    }
    for case in cases:
        bucket = split_counts[case['split']]
        bucket['cases'] += 1
        if case['kind'] != 'NO_EVIDENCE':
            bucket['annotated'] += 1
    annotated_cases = sum(bucket['annotated'] for bucket in split_counts.values())

    summary = {
        'generatedBy': 'scripts/retrieval-eval/gen-corpus.py',
        'seed': args.seed,
        'topics': len(TOPICS),
        'documents': len(manifest),
        'totalChars': sum(doc['chars'] for doc in manifest),
        'estimatedChunks': estimated_chunks,
        'cases': len(cases),
        'annotatedCases': annotated_cases,
        'splits': split_counts,
    }
    (root / 'manifest.json').write_text(
        json.dumps({'summary': summary, 'documents': manifest}, ensure_ascii=False, indent=2),
        encoding='utf-8',
    )
    (root / 'cases.json').write_text(
        json.dumps({'source': 'gen-corpus.py', 'total': len(cases), 'cases': cases},
                   ensure_ascii=False, indent=2),
        encoding='utf-8',
    )

    print(f"主题 {len(TOPICS)} 个，文档 {len(manifest)} 份，总字数 {summary['totalChars']}，"
          f"题卡 {len(cases)} 道（有标注 {annotated_cases} 道）")
    print(f"预计切块：{estimated_chunks} 块（按后端 800 字窗口 + 120 字重叠逻辑估算）")
    validation_annotated = split_counts['validation']['annotated']
    ratio = validation_annotated / annotated_cases * 100 if annotated_cases else 0
    print(f"split 分布：tune {split_counts['tune']['cases']} 道（有标注 {split_counts['tune']['annotated']}）、"
          f"validation {split_counts['validation']['cases']} 道（有标注 {validation_annotated}，"
          f"占有标注题 {ratio:.1f}%）")
    print(f"输出目录：{root}")

    checked_evidence, failures = verify_evidence(root, cases)
    if failures:
        print(f"自检失败：共检查 {checked_evidence} 条 requiredEvidence，{len(failures)} 条未唯一命中 1 个文件")
        for failure in failures:
            print(f"  - {failure}")
        raise SystemExit(1)
    print(f"自检通过：{checked_evidence} 条 requiredEvidence 均唯一命中 1 个文件")


if __name__ == '__main__':
    main()
