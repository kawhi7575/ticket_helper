// ==UserScript==
// @name         12306 抢票助手 Pro
// @namespace    http://tampermonkey.net/
// @version      1.4.2
// @description  自动查票、下单 
// @author       kl2
// @match        https://kyfw.12306.cn/otn/*
// @noframes
// @updateURL    none
// @downloadURL  none
// @grant        none
// @license      MIT
// ==/UserScript==

(function() {
    'use strict';

    console.log('>>> 12306 抢票助手 Pro 已加载 <<<');

    // ==========================================
    // 0. Configuration (配置)
    // ==========================================
    // 站点简码映射表 (Name -> Code)
    // 从 https://kyfw.12306.cn/otn/resources/js/framework/station_name.js 获取
    let stationMap = {};

    /**
     * @description 从12306官网获取最新的站点简码表，并解析存入 stationMap
     * @returns {Promise<void>} 无返回值，异步更新全局 stationMap
     */
    async function fetchStationMap() {
        try {
            console.log('正在获取站点简码表...');
            const response = await fetch('https://kyfw.12306.cn/otn/resources/js/framework/station_name.js');
            const text = await response.text();
            // 格式: var station_names ='@bjb|北京北|VAP|beijingbei|bjb|0@bjd|北京东|BOP|beijingdong|bjd|1...'
            const start = text.indexOf("'");
            const end = text.lastIndexOf("'");
            if (start > -1 && end > -1) {
                const data = text.substring(start + 1, end);
                const parts = data.split('@');
                parts.forEach(part => {
                    if (!part) return;
                    const fields = part.split('|');
                    if (fields.length >= 3) {
                        stationMap[fields[1]] = fields[2];
                    }
                });
                const count = Object.keys(stationMap).length;
                console.log(`站点简码表加载完成，共 ${count} 个站点`);
                if (typeof UIModule !== 'undefined' && UIModule.log) {
                    UIModule.log(`站点简码表加载完成，共 ${count} 个站点`, 'success');
                }
            }
        } catch (e) {
            console.error('获取站点简码表失败:', e);
            if (typeof UIModule !== 'undefined' && UIModule.log) {
                UIModule.log('获取站点简码表失败，请检查网络', 'error');
            }
        }
    }

    // ==========================================
    // 1. NetworkModule (网络请求)
    // ==========================================
    const NetworkModule = (() => {
        const BASE_URL = 'https://kyfw.12306.cn';
        // 不记录响应原文、请求参数、证件或令牌。
        function fault(message, transient = false) {
            return Object.assign(new Error(message), {transient});
        }

        async function read(url, options, asPage = false) {
            let response, body;
            try {
                response = await fetch(BASE_URL + url, {
                    ...options, cache:'no-store', signal:AbortSignal.timeout(10000)
                });
                body = (await response.text()).trim();
            } catch (error) {
                throw fault(error.name === 'TimeoutError' ? '请求超时' : '网络请求失败', true);
            }
            const http = 'HTTP ' + response.status;
            if (response.redirected) throw fault(http + '，发生跳转，请在官网核对登录');
            if (!response.ok) {
                const temporary = [502,503,504].includes(response.status) && !response.headers.has('retry-after');
                throw fault(http, temporary);
            }
            if (!body) throw fault(http + '，响应为空', true);
            if (asPage) return body;
            try {
                return JSON.parse(body);
            } catch {
                if (/^</.test(body)) {
                    const login = /扫码登录|账号登录|用户登录|loginForm/i.test(body);
                    throw fault(http + (login ? '，返回登录页，请重新登录' : '，返回网页而非 JSON，请查看官网提示'));
                }
                throw fault(http + '，响应格式异常，无法解析 JSON');
            }
        }

        async function queryPath(date) {
            const html = await read('/otn/leftTicket/init', {}, true);
            const path = html.match(/\bCLeftTicketUrl\s*=\s*['"](leftTicket\/query[A-Za-z0-9]*)['"]/);
            const min = html.match(/\binit_minPeriod\s*=\s*['"](\d{4}-\d{2}-\d{2})['"]/);
            const max = html.match(/\binit_maxPeriod\s*=\s*['"](\d{4}-\d{2}-\d{2})['"]/);
            if (!path || !min || !max) throw new Error('官网查询配置无法识别，请打开官网余票查询页检查');
            if (!date || date < min[1] || date > max[1]) {
                throw new Error('官网可查日期为 ' + min[1] + ' 至 ' + max[1]);
            }
            return '/otn/' + path[1];
        }

        /**
         * @description 发送 HTTP 请求的通用封装
         * @param {string} url - 请求地址（相对路径或绝对路径）
         * @param {Object} options - fetch 选项 (method, headers, body 等)
         * @returns {Promise<Object|string>} 返回 JSON 对象或文本内容
         */
        async function request(url, options = {}) {
            const defaultOptions = {
                method: 'GET',
                headers: {
                    'X-Requested-With': 'XMLHttpRequest',
                    ...(options.body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } : {})
                },
                referrer: BASE_URL + '/otn/leftTicket/init'
            };
            const finalOptions = { ...defaultOptions, ...options };
            if (options.headers) {
                finalOptions.headers = { ...defaultOptions.headers, ...options.headers };
            }
            return read(url, finalOptions);
        }

        return {
            // 仅检查未完成订单，未知结构一律不能作为允许重试的依据。
            async incomplete(train) {
                const result = await request('/otn/queryOrder/queryMyOrderNoComplete', {
                    method:'POST', body:'_json_att='
                });
                if (result?.status !== true || result.messages?.length || !Object.hasOwn(result, 'data')) return 'unknown';
                const data = result.data;
                if (data === '' && (!result.httpstatus || result.httpstatus === 200)) return 'empty';
                if (!data || typeof data !== 'object') return 'unknown';
                if (data.to_page === 'cache' || data.orderCacheDTO) return 'pending';
                const list = data.orderDBList;
                if (!Array.isArray(list)) return 'unknown';
                if (!list.length) return data.to_page === 'db' ? 'empty' : 'unknown';
                const match = list.some(order => order?.tickets?.some(ticket => {
                    const dto = ticket?.stationTrainDTO;
                    return dto?.station_train_code === train.trainCode &&
                        ticket.start_train_date_page === train.travelDate &&
                        dto.from_station_telecode === train.fromStation &&
                        dto.to_station_telecode === train.toStation;
                }));
                return match ? 'matched' : 'other';
            },
            queryPath,
            /**
             * @description 检查用户是否登录
             * @returns {Promise<boolean>} true 已登录, false 未登录
             */
            async checkLoginStatus() {
                try {
                    const data = await request('/otn/login/checkUser', { method: 'POST', body: '_json_att=' });
                    return data && data.data && data.data.flag === true;
                } catch (e) { throw new Error('登录检查失败：' + e.message); }
            },
            /**
             * @description 查询余票信息
             * @param {string} trainDate - 发车日期 (YYYY-MM-DD)
             * @param {string} fromStation - 出发站简码
             * @param {string} toStation - 到达站简码
             * @param {string} purposeCodes - 乘客类型代码 (默认 'ADULT')
             * @returns {Promise<Object>} 查询结果 JSON
             */
            async queryTickets(path, trainDate, fromStation, toStation, purposeCodes = 'ADULT') {
                const params = new URLSearchParams({
                    'leftTicketDTO.train_date': trainDate,
                    'leftTicketDTO.from_station': fromStation,
                    'leftTicketDTO.to_station': toStation,
                    'purpose_codes': purposeCodes
                });
                return request(`${path}?${params.toString()}`);
            },
            /**
             * @description 提交预订请求 (下单第一步)
             * @param {string} secretStr - 车次加密字符串
             * @param {string} trainDate - 发车日期
             * @param {string} backTrainDate - 返程日期 (通常同去程)
             * @param {string} fromStationName - 出发站中文名
             * @param {string} toStationName - 到达站中文名
             * @returns {Promise<Object>} 响应结果
             */
            async submitOrderRequest(secretStr, trainDate, backTrainDate, fromStationName, toStationName) {
                const body = new URLSearchParams({
                    'secretStr': decodeURIComponent(secretStr),
                    'train_date': trainDate,
                    'back_train_date': backTrainDate,
                    'tour_flag': 'dc',
                    'purpose_codes': 'ADULT',
                    'query_from_station_name': fromStationName,
                    'query_to_station_name': toStationName,
                    'undefined': '' 
                });
                return request('/otn/leftTicket/submitOrderRequest', { method: 'POST', body: body });
            },
            /**
             * @description 获取下单页面初始化 HTML (下单第二步)
             * @returns {Promise<string>} 页面 HTML 文本，用于提取 Token 和 Key
             */
            async getInitDcPage() {
                return read('/otn/confirmPassenger/initDc', {
                    method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
                    body:'_json_att='
                }, true);
            },
            /**
             * @description 获取常用联系人列表
             * @returns {Promise<Object>} 包含联系人列表的 JSON
             */
            async getPassengerDTOs() {
                return request('/otn/confirmPassenger/getPassengerDTOs', { method: 'POST', body: '_json_att=' });
            },
            /**
             * @description 检查订单信息 (下单第三步)
             * @param {string} passengerTicketStr - 乘客票务字符串
             * @param {string} oldPassengerStr - 旧乘客字符串
             * @param {string} tourFlag - 旅行类型 (默认 'dc')
             * @param {string} token - 提交 Token
             * @returns {Promise<Object>} 检查结果
             */
            async checkOrderInfo(passengerTicketStr, oldPassengerStr, tourFlag = 'dc', token) {
                 const body = new URLSearchParams({
                    'cancel_flag': '2',
                    'bed_level_order_num': '000000000000000000000000000000',
                    'passengerTicketStr': passengerTicketStr,
                    'oldPassengerStr': oldPassengerStr,
                    'tour_flag': tourFlag,
                    'randCode': '',
                    'whatsSelect': '1',
                    'sessionId': '',
                    'sig': '',
                    'scene': 'nc_login',
                    '_json_att': '',
                    'REPEAT_SUBMIT_TOKEN': token
                });
                return request('/otn/confirmPassenger/checkOrderInfo', { method: 'POST', body: body });
            },
            /**
             * @description 获取排队人数 (下单第四步)
             * @param {string|Date} trainDate - 发车日期
             * @param {string} trainNo - 列车编号
             * @param {string} stationTrainCode - 车次代码
             * @param {string} seatType - 席别代码
             * @param {string} fromStationTelecode - 出发站代码
             * @param {string} toStationTelecode - 到达站代码
             * @param {string} token - 提交 Token
             * @returns {Promise<Object>} 排队信息
             */
            async getQueueCount(trainDate, trainNo, stationTrainCode, seatType, fromStationTelecode, toStationTelecode, token, leftTicket, location) {
                 const body = new URLSearchParams({
                    'train_date': new Date(trainDate).toString(),
                    'train_no': trainNo,
                    'stationTrainCode': stationTrainCode,
                    'seatType': seatType,
                    'fromStationTelecode': fromStationTelecode,
                    'toStationTelecode': toStationTelecode,
                    'leftTicket': leftTicket,
                    'purpose_codes': '00',
                    'train_location': location,
                    '_json_att': '',
                    'REPEAT_SUBMIT_TOKEN': token
                });
                return request('/otn/confirmPassenger/getQueueCount', { method: 'POST', body: body });
            },
            /**
             * @description 确认提交订单 (下单第五步，最终步骤)
             * @param {string} passengerTicketStr - 乘客票务字符串
             * @param {string} oldPassengerStr - 旧乘客字符串
             * @param {string} keyCheckIsChange - 关键检查 Key
             * @param {string} token - 提交 Token
             * @param {string} leftTicketStr - 余票字符串
             * @param {string} trainLocation - 列车位置代码
             * @returns {Promise<Object>} 提交结果
             */
            async confirmSingleForQueue(passengerTicketStr, oldPassengerStr, keyCheckIsChange, token, leftTicketStr, trainLocation) {
                 const body = new URLSearchParams({
                    'passengerTicketStr': passengerTicketStr,
                    'oldPassengerStr': oldPassengerStr,
                    'purpose_codes': '00',
                    'key_check_isChange': keyCheckIsChange,
                    'leftTicketStr': leftTicketStr, // 直接传递
                    'train_location': trainLocation, 
                    'choose_seats': '',
                    'seatDetailType': '000',
                    'is_jy': 'N',
                    'is_cj': 'Y', 
                    'encryptedData': '',
                    'whatsSelect': '1',
                    'roomType': '00',
                    'dwAll': 'N',
                    '_json_att': '',
                    'REPEAT_SUBMIT_TOKEN': token
                });
                return request('/otn/confirmPassenger/confirmSingleForQueue', { method: 'POST', body: body });
            },

        };
    })();

    // ==========================================
    // 2. TicketLogicModule (车票解析)
    // ==========================================
    const TicketLogicModule = (() => {
        const SEAT_INDEX_MAP = {
            '商务座': 32, '一等座': 31, '二等座': 30,
            '软卧': 23, '硬卧': 28, '硬座': 29, '无座': 26
        };

        /**
         * @description 解析单条车次原始数据字符串
         * @param {string} rawString - 12306 返回的原始字符串 (以 | 分隔)
         * @returns {Object|null} 解析后的车次信息对象，解析失败返回 null
         */
        function parseTrainInfo(rawString) {
            if (!rawString) return null;
            const parts = rawString.split('|');
            if (parts.length < 33) return null;

            return {
                secretStr: parts[0],
                status: parts[1],
                trainNo: parts[2],
                trainCode: parts[3],
                fromStation: parts[6],
                toStation: parts[7],
                startTime: parts[8],
                endTime: parts[9],
                duration: parts[10],
                canBuy: parts[11],
                leftTicket: parts[12],
                trainDate: parts[13],
                trainLocation: parts[15],
                tickets: Object.fromEntries(Object.entries(SEAT_INDEX_MAP)
                    .map(([name, index]) => [name, parts[index] || ''])),
                raw: rawString
            };
        }

        /**
         * @description 判断是否有余票
         * @param {string} stockStr - 余票字符串 ('有', '无', 或数字)
         * @returns {boolean} true 有票, false 无票
         */
        function hasTicket(stockStr) {
            if (!stockStr) return false;
            if (stockStr === '有') return true;
            if (stockStr === '无') return false;
            const num = parseInt(stockStr, 10);
            return !isNaN(num) && num > 0;
        }

        return {
            /**
             * @description 在查询结果中查找符合条件的目标车次
             * @param {Array<string>} resultList - 查票接口返回的 result 数组
             * @param {string} targetTrainCode - 目标车次号 (如 G123)
             * @param {Array<string>} targetSeats - 目标席别列表 (如 ['二等座', '一等座'])
             * @returns {Object|null} 找到的可用车次对象，未找到返回 null
             */
            findTargetTrain(resultList, targetTrainCode, targetSeats = ['二等座']) {
                if (!resultList || !Array.isArray(resultList)) return null;
                for (const rawStr of resultList) {
                    const info = parseTrainInfo(rawStr);
                    if (!info) continue;
                    if (info.trainCode.toUpperCase() === targetTrainCode.toUpperCase()) {
                        if (info.canBuy !== 'Y') continue;
                        for (const seatName of targetSeats) {
                            const stock = info.tickets[seatName];
                            if (hasTicket(stock) && info.secretStr) {
                                return {
                                    secretStr: info.secretStr,
                                    trainDate: info.trainDate,
                                    trainNo: info.trainNo,
                                    trainCode: info.trainCode,
                                    fromStation: info.fromStation,
                                    toStation: info.toStation,
                                    seatName: seatName,
                                    leftTicket: info.leftTicket,
                                    trainLocation: info.trainLocation
                                };
                            }
                        }
                    }
                }
                return null;
            },
            validateSeats(rows, codes, seats) {
                const invalid = seats.filter(name => !Object.hasOwn(SEAT_INDEX_MAP, name));
                if (!seats.length || invalid.length) throw new Error('请检查席别：' + (invalid.join('、') || '未填写'));
                const trains = rows.map(parseTrainInfo).filter(t => t && codes.includes(t.trainCode.toUpperCase()));
                if (!trains.length) throw new Error('当天未找到目标车次，请核对日期、车站和车次');
                const offered = Object.keys(SEAT_INDEX_MAP).filter(name =>
                    trains.some(t => !['', '--', '-'].includes(t.tickets[name].trim())));
                if (offered.length && !seats.some(name => offered.includes(name))) {
                    throw new Error('所选席别不匹配。查询结果包含：' + offered.join('、') + '。请手动选择');
                }
            },
            _parseTrainInfo: parseTrainInfo
        };
    })();

    // ==========================================
    // 3. OrderLogicModule (下单逻辑)
    // ==========================================
    const OrderLogicModule = (() => {
        const REGEX_TOKEN = /globalRepeatSubmitToken\s*=\s*'(\w+)'/;
        const REGEX_KEY_CHECK = /'key_check_isChange':'(\w+)'/;
        const REGEX_LEFT_TICKET = /'leftTicketStr'\s*:\s*'([^']+)'/;

        const SEAT_TYPE_CODE = {
            '商务座': '9', '特等座': 'P', '一等座': 'M', '二等座': 'O',
            '高级软卧': '6', '软卧': '4', '硬卧': '3', '硬座': '1', '无座': '1'
        };

        const TICKET_TYPE_CODE = { '成人': '1', '儿童': '2', '学生': '3', '残军': '4' };

        /**
         * @description 构造提交订单所需的乘客字符串
         * @param {Array<Object>} passengers - 乘客对象列表
         * @param {string} seatCode - 席别代码
         * @returns {Object} 包含 passengerTicketStr 和 oldPassengerStr
         */
        function buildPassengerStrings(passengers, seatCode) {
            let passengerTicketList = [];
            let oldPassengerList = [];
            passengers.forEach(p => {
                let ticketType = '';
                // 如果是学生乘客并勾选了学生票，则强制使用学生票类型（'3'），否则使用乘客本身的类型或默认为成人
                if ((p.passenger_type || TICKET_TYPE_CODE[p.passenger_type_name]) == '3'){
                    ticketType = p.isStudentTicket ? '3' : '1';
                } else {
                    ticketType = (p.passenger_type || TICKET_TYPE_CODE[p.passenger_type_name] || '1');
                }
                const allEncStr = p.allEncStr || '';
                const pStr = `${seatCode},0,${ticketType},${p.passenger_name},${p.passenger_id_type_code},${p.passenger_id_no},${p.mobile_no || ''},N,${allEncStr}`;
                passengerTicketList.push(pStr);
                const oldStr = `${p.passenger_name},${p.passenger_id_type_code},${p.passenger_id_no},${ticketType}_`;
                oldPassengerList.push(oldStr);
            });
            return {
                passengerTicketStr: passengerTicketList.join('_'), 
                oldPassengerStr: oldPassengerList.join('') 
            };
        }

        return {
            /**
             * @description 执行完整的下单流程 (Submit -> InitDc -> CheckOrder -> GetQueue -> Confirm)
             * @param {Object} trainInfo - 目标车次信息
             * @param {Array<Object>} passengers - 乘客列表
             * @returns {Promise<Object>} 结果对象 { queued: boolean, error?: string }
             */
            async executeOrderSequence(trainInfo, passengers, active = () => true) {
                let step = '初始预订';
                let confirmationSent = false;
                function ensureActive() {
                    if (!active()) throw new Error('任务已停止');
                }
                console.log(`[OrderLogic] Starting order sequence for ${trainInfo.trainCode}`);
                try {
                    ensureActive();
                    const submitRes = await NetworkModule.submitOrderRequest(
                        trainInfo.secretStr,
                        trainInfo.travelDate,
                        trainInfo.travelDate,
                        trainInfo.fromName,
                        trainInfo.toName
                    );
                    ensureActive();
                    // 只处理确认入队之前的明确缺票拒绝，网络异常不代表拒绝。
                    const soldOut = /余票不足|票已售完|车票售罄|票额不足/;
                    if (submitRes?.status === false && Array.isArray(submitRes.messages)
                        && submitRes.messages.some(msg => soldOut.test(msg))) return {soldOut:true};
                    if (submitRes?.status !== true || submitRes.data === false) {
                        throw new Error('官网未接受预订，请查看官网提示');
                    }
                    console.log('[OrderLogic] Step 1 Success');

                    step = '读取确认页';
                    const htmlContent = await NetworkModule.getInitDcPage();
                    ensureActive();
                    const tokenMatch = htmlContent.match(REGEX_TOKEN);
                    const keyMatch = htmlContent.match(REGEX_KEY_CHECK);
                    const leftTicketMatch = htmlContent.match(REGEX_LEFT_TICKET);

                    if (!tokenMatch || !keyMatch) throw new Error('确认页缺少必要字段');
                    if (!leftTicketMatch) throw new Error('确认页缺少余票信息');

                    const token = tokenMatch[1];
                    const keyCheckIsChange = keyMatch[1];
                    const leftTicketStr = leftTicketMatch[1];

                    const seatCode = SEAT_TYPE_CODE[trainInfo.seatName] || 'O';
                    const { passengerTicketStr, oldPassengerStr } = buildPassengerStrings(passengers, seatCode);

                    step = '校验订单';
                    const checkRes = await NetworkModule.checkOrderInfo(passengerTicketStr, oldPassengerStr, 'dc', token);
                    ensureActive();
                    if (checkRes?.data?.submitStatus === false && soldOut.test(checkRes.data.errMsg)) {
                        return {soldOut:true};
                    }
                    if (checkRes?.status !== true || checkRes.data?.submitStatus !== true) {
                         throw new Error('官网未通过订单校验');
                    }
                    console.log('[OrderLogic] Step 3 Success');

                    step = '检查队列';
                    const dateObj = new Date(trainInfo.travelDate + 'T00:00:00+08:00');
                    const queueRes = await NetworkModule.getQueueCount(
                        dateObj, trainInfo.trainNo, trainInfo.trainCode, seatCode,
                        trainInfo.fromStation, trainInfo.toStation, token, leftTicketStr, trainInfo.trainLocation
                    );
                    ensureActive();
                    if (queueRes?.status !== true || !queueRes.data || queueRes.data.op_2 === 'true' || queueRes.data.op_2 === true) {
                        throw new Error('排队检查未通过');
                    }
                    
                    step = '确认入队';
                    confirmationSent = true;
                    const confirmRes = await NetworkModule.confirmSingleForQueue(
                        passengerTicketStr, oldPassengerStr, keyCheckIsChange, token, leftTicketStr, trainInfo.trainLocation
                    );

                    if (confirmRes?.status === true && confirmRes.data?.submitStatus === true) {
                        return { queued: true };
                    } else {
                        throw new Error('官网未确认排队结果');
                    }
                } catch (error) {
                    return {
                        queued:false, error:step + ' · ' + error.message,
                        confirmationSent,
                        retryable:!confirmationSent && error.transient === true
                    };
                }
            },
            _buildPassengerStrings: buildPassengerStrings,
            REGEX_TOKEN,
            REGEX_KEY_CHECK,
            REGEX_LEFT_TICKET
        };
    })();

    // ==========================================
    // 4. UIModule (用户界面)
    // ==========================================
    const UIModule = (() => {
        const STYLES = `
            #ticket-helper-panel {
                position: fixed; top: 50px; right: 20px; width: 320px;
                background: #fff; border: 1px solid #ddd; box-shadow: 0 2px 10px rgba(0,0,0,0.1);
                z-index: 9999; border-radius: 8px; font-family: sans-serif; font-size: 14px;
            }
            .th-header {
                padding: 10px 15px; background: #3b82f6; color: white;
                border-radius: 8px 8px 0 0; display: flex; justify-content: space-between; align-items: center;
                font-weight: bold; cursor: move;
            }
            .th-body { padding: 15px; max-height: 500px; overflow-y: auto; }
            .th-form-group { margin-bottom: 12px; }
            .th-form-group label { display: block; margin-bottom: 5px; color: #374151; font-weight: 500; }
            .th-input, .th-select { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 4px; box-sizing: border-box; }
            .th-btn {
                width: 100%; padding: 10px; border: none; border-radius: 4px; color: white; font-weight: bold; cursor: pointer; transition: background 0.2s;
            }
            .th-btn-primary { background: #3b82f6; }
            .th-btn-primary:hover { background: #2563eb; }
            .th-btn-danger { background: #ef4444; }
            .th-btn-danger:hover { background: #dc2626; }
            .th-log-area {
                margin-top: 15px; padding: 10px; background: #f3f4f6; border-radius: 4px; height: 150px; overflow-y: auto; font-family: monospace; font-size: 12px; color: #333; border: 1px solid #e5e7eb;
            }
            .th-log-entry { margin-bottom: 4px; }
            .th-log-info { color: #2563eb; }
            .th-log-success { color: #059669; }
            .th-log-error { color: #dc2626; }
            .th-log-warn { color: #d97706; }
        `;

        let state = {
            isRunning: false,
            config: {
                fromStation: '上海', toStation: '杭州', trainDate: new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'}),
                trainCodes: [], seatTypes: [], passengers: []
            },
            passengersList: []
        };
        let originalTitle;
        let logContainer = null, onStartCallback = null, onStopCallback = null;

        /**
         * @description 创建并插入 UI 面板到页面
         */
        function createPanel() {
            const oldPanel = document.getElementById('ticket-helper-panel');
            if (oldPanel) oldPanel.remove();
            const styleEl = document.createElement('style');
            styleEl.textContent = STYLES;
            document.head.appendChild(styleEl);

            const panel = document.createElement('div');
            panel.id = 'ticket-helper-panel';
            panel.innerHTML = `
                <div class="th-header">
                    <span>🚄 12306 抢票助手 1.4.2</span>
                    <span style="font-size:12px; cursor:pointer;" id="th-close">✕</span>
                </div>
                <div class="th-body">
                    <div class="th-form-group">
                        <label>出发日期</label>
                        <input type="date" class="th-input" id="th-date" value="${state.config.trainDate}">
                    </div>
                    <div class="th-form-group">
                        <label for="th-start-time">开售日期和时间（北京时间，留空立即开始）</label>
                        <input type="datetime-local" class="th-input" id="th-start-time" step="1">
                        <label for="th-duration">最多查票几分钟（1–60）</label>
                        <input type="number" class="th-input" id="th-duration" min="1" max="60" value="10">
                        <small>可切到后台。请保持登录、电脑唤醒，不要刷新或关闭此页。</small>
                    </div>
                    <div class="th-form-group" style="display:flex; gap:10px;">
                        <div style="flex:1"><label>出发站 (中文)</label><input type="text" class="th-input" id="th-from" value="${state.config.fromStation}" placeholder="如 上海"></div>
                        <div style="flex:1"><label>到达站 (中文)</label><input type="text" class="th-input" id="th-to" value="${state.config.toStation}" placeholder="如 杭州"></div>
                    </div>
                    <div class="th-form-group">
                        <label>车次按优先级排列（逗号分隔，只订一趟）</label>
                        <input type="text" class="th-input" id="th-trains" placeholder="如 G123,G456">
                    </div>
                    <div class="th-form-group">
                        <label>席别优先 (逗号分隔)</label>
                        <input type="text" class="th-input" id="th-seats" value="二等座,一等座" placeholder="二等座,一等座">
                    </div>
                    <div class="th-form-group">
                        <label>乘车人 (需先登录)</label>
                        <div id="th-passenger-list" style="max-height:80px; overflow-y:auto; border:1px solid #eee; padding:5px;">
                            <span style="color:#999;">点击刷新加载乘车人...</span>
                        </div>
                        <button id="th-refresh-passengers" style="margin-top:5px; font-size:12px; padding:2px 5px;">刷新乘车人</button>
                    </div>
                    <a href="/otn/view/train_order.html" target="_blank" rel="noopener noreferrer">核对官网未完成订单 ↗</a>
                    <div id="th-status" role="status" style="padding:8px 0;color:#164e90;line-height:1.5">未启动</div>
                    <button id="th-preview" type="button" class="th-btn" style="color:#234;margin-bottom:6px">仅查一次（不下单）</button>
                    <button id="th-action-btn" class="th-btn th-btn-primary">开始抢票</button>
                    <div class="th-log-area" id="th-logs"><div class="th-log-entry th-log-info">面板已就绪...</div></div>
                </div>
            `;
            document.body.appendChild(panel);
            bindEvents();
            makeDraggable(panel);
            logContainer = document.getElementById('th-logs');
        }

        /**
         * @description 绑定 UI 事件监听器
         */
        function bindEvents() {
            document.getElementById('th-close').addEventListener('click', () => {
                if (state.isRunning) stop();
                document.getElementById('ticket-helper-panel').style.display = 'none';
            });
            document.getElementById('th-preview').addEventListener('click', () => preview(getConfig()));
            document.getElementById('th-action-btn').addEventListener('click', () => {
                state.isRunning ? stop() : start();
            });
            document.getElementById('th-refresh-passengers').addEventListener('click', async () => {
                log('正在获取乘客列表...', 'info');
                try {
                    const res = await NetworkModule.getPassengerDTOs();
                    if (state.isRunning) return;
                    if (res.data && res.data.normal_passengers) {
                        state.passengersList = res.data.normal_passengers;
                        renderPassengers(state.passengersList);
                        log(`成功获取 ${state.passengersList.length} 位乘客`, 'success');
                    } else { log('未获取到乘客，请确认已登录', 'error'); }
                } catch (e) { log('获取乘客失败: ' + e.message, 'error'); }
            });
        }

        /**
         * @description 渲染乘客列表复选框
         * @param {Array<Object>} list - 乘客数据列表
         */
        function renderPassengers(list) {
            const container = document.getElementById('th-passenger-list');
            container.innerHTML = '';
            list.forEach((p, index) => {
                const isStudent = p.passenger_type_name === '学生' || p.passenger_type === '3';
                const div = document.createElement('div');
                div.style.marginBottom = '4px';
                
                let html = `<label style="display:inline-flex; align-items:center; margin-right:10px; font-weight:normal;">
                    <input type="checkbox" class="th-p-check" value="${index}"><span></span>
                </label>`;
                
                if (isStudent) {
                    html += `<label style="display:inline-flex; align-items:center; font-size:12px; color:#666;">
                        <input type="checkbox" class="th-p-student-check" style="margin-left:5px;"> 学生票
                    </label>`;
                }
                
                div.innerHTML = html;
                div.querySelector('span').textContent = p.passenger_name;
                container.appendChild(div);
            });
        }

        /**
         * @description 获取当前 UI 配置
         * @returns {Object} 配置对象
         */
        function getConfig() {
            const date = document.getElementById('th-date').value;
            const fromName = document.getElementById('th-from').value.trim();
            const toName = document.getElementById('th-to').value.trim();
            
            // 尝试从 stationMap 获取简码，如果找不到则认为用户输入的就是简码
            const from = stationMap[fromName] || fromName;
            const to = stationMap[toName] || toName;

            const trains = document.getElementById('th-trains').value.toUpperCase().split(/[,，]/).map(s => s.trim()).filter(s => s);
            const seats = document.getElementById('th-seats').value.split(/[,，]/).map(s => s.trim()).filter(s => s);
            const startTime = document.getElementById('th-start-time').value;
            const duration = Number(document.getElementById('th-duration').value);
            
            const selectedPassengers = [];
            document.querySelectorAll('#th-passenger-list .th-p-check:checked').forEach(checkbox => {
                const passengerData = { ...state.passengersList[Number(checkbox.value)] };
                // 检查同一行是否勾选了“学生票”
                const parentDiv = checkbox.closest('div');
                const studentCheck = parentDiv.querySelector('.th-p-student-check');
                if (studentCheck && studentCheck.checked) {
                    passengerData.isStudentTicket = true;
                }
                selectedPassengers.push(passengerData);
            });
            return { trainDate: date, fromName, toName, fromStation: from, toStation: to, trainCodes: [...new Set(trains)], seatTypes: seats, passengers: selectedPassengers, startTime, duration };
        }

        /**
         * @description 启动任务
         */
        function start() {
            const config = getConfig();
            if (config.trainCodes.length === 0) return log('请输入目标车次', 'warn');
            if (config.passengers.length === 0) return log('请选择至少一位乘车人', 'warn');
            if (!config.trainDate || !config.seatTypes.length) return log('请填写日期和席别', 'warn');
            if (![config.fromStation, config.toStation].every(code => /^[A-Z]{3}$/.test(code))) {
                return log('无法识别站名，请检查站名或等待站点表加载', 'warn');
            }
            if (!document.getElementById('th-start-time').checkValidity()) return log('请填完整开售时间或清空', 'warn');
            try { schedule(config); } catch (error) { return log(error.message, 'warn'); }
            const summary = `${config.trainDate} ${config.fromName} → ${config.toName}，${config.passengers.length} 人\n`
                + `${config.trainCodes.join('、')}，${config.seatTypes.join('、')}\n`;
            const when = config.startTime ? config.startTime.replace('T', ' ') + ' 北京时间' : '立即开始';
            if (!window.confirm(summary + when + '，最多查票 ' + config.duration + ' 分钟。\n按优先级自动预订第一趟匹配的车次，只提交一单。确认启动？')) return;
            state.config = config;
            originalTitle ??= document.title;
            document.title = '【定时查票】' + originalTitle;
            state.isRunning = true;
            freezeInputs(true);
            document.getElementById('th-preview').disabled = true;
            const btn = document.getElementById('th-action-btn');
            btn.textContent = '停止抢票'; btn.className = 'th-btn th-btn-danger';
            log('开始抢票任务...', 'info');
            if (onStartCallback) onStartCallback(config);
        }

        /**
         * @description 停止任务
         */
        function freezeInputs(disabled) {
            document.querySelectorAll('#ticket-helper-panel input, #th-refresh-passengers')
                .forEach(field => { field.disabled = disabled; });
        }

        function status(message) {
            document.getElementById('th-status').textContent = message;
            if (!state.isRunning && originalTitle) document.title = '【' + message.split('，')[0].slice(0, 16) + '】' + originalTitle;
        }

        function stop() {
            document.title = originalTitle;
            state.isRunning = false;
            freezeInputs(false);
            status('已停止，请核对官网订单');
            document.getElementById('th-preview').disabled = false;
            const btn = document.getElementById('th-action-btn');
            btn.textContent = '开始抢票'; btn.className = 'th-btn th-btn-primary';
            log('已停止后续请求，已发出的请求无法撤回', 'warn');
            if (onStopCallback) onStopCallback();
        }

        /**
         * @description 输出日志到面板
         * @param {string} msg - 日志消息
         * @param {string} type - 日志类型 ('info' | 'success' | 'error' | 'warn')
         */
        function log(msg, type = 'info') {
            if (!logContainer) return;
            const entry = document.createElement('div');
            entry.className = `th-log-entry th-log-${type}`;
            const time = new Date().toLocaleTimeString();
            entry.textContent = `[${time}] ${msg}`;
            if (logContainer.childElementCount >= 100) logContainer.firstElementChild.remove();
            logContainer.appendChild(entry);
            logContainer.scrollTop = logContainer.scrollHeight;
        }

        /**
         * @description 使元素可拖拽
         * @param {HTMLElement} element - 目标元素
         */
        function makeDraggable(element) {
            const header = element.querySelector('.th-header');
            let isDragging = false, startX, startY, initialLeft, initialTop;
            header.addEventListener('mousedown', (e) => {
                isDragging = true; startX = e.clientX; startY = e.clientY;
                const rect = element.getBoundingClientRect(); initialLeft = rect.left; initialTop = rect.top;
                element.style.right = 'auto'; element.style.left = initialLeft + 'px'; element.style.top = initialTop + 'px';
            });
            document.addEventListener('mousemove', (e) => {
                if (!isDragging) return;
                element.style.left = (initialLeft + e.clientX - startX) + 'px';
                element.style.top = (initialTop + e.clientY - startY) + 'px';
            });
            document.addEventListener('mouseup', () => isDragging = false);
        }

        return {
            init: (startCb, stopCb) => { createPanel(); onStartCallback = startCb; onStopCallback = stopCb; log('抢票助手 UI 已初始化', 'success'); },
            log: log,
            stop, status,
            getIsRunning: () => state.isRunning
        };
    })();

    // ==========================================
    // 5. Main Logic (主控)
    // ==========================================
    let generation = 0;
    let cancelWait;

    async function lookup(config, path, waiting = false) {
        const { trainDate, fromStation, toStation, trainCodes, seatTypes } = config;
        const result = await NetworkModule.queryTickets(path, trainDate, fromStation, toStation);
        if (result?.status !== true || !Array.isArray(result.data?.result)) {
            throw new Error('官网未返回有效余票，请检查官网查询页及登录状态');
        }
        const rows = result.data.result;
        // 开售瞬间车次列表可能还没更新。只读检查仍立即报告缺少车次。
        if (waiting && !rows.some(row => trainCodes.includes(row.split('|')[3]?.toUpperCase()))) return null;
        TicketLogicModule.validateSeats(rows, trainCodes, seatTypes);
        for (const code of trainCodes) {
            const match = TicketLogicModule.findTargetTrain(rows, code, seatTypes);
            if (match) return { ...match, travelDate: trainDate, fromName: config.fromName, toName: config.toName };
        }
        return null;
    }

    // 只读路径没有排队、定时器或提交逻辑。
    async function preview(config) {
        if (UIModule.getIsRunning()) return;
        if (!config.trainCodes.length || ![config.fromStation, config.toStation].every(x => /^[A-Z]{3}$/.test(x))) {
            return UIModule.log('请先填好车站和车次', 'warn');
        }
        const button = document.getElementById('th-preview');
        button.disabled = true;
        try {
            const path = await NetworkModule.queryPath(config.trainDate);
            const train = await lookup(config, path);
            UIModule.log(train ? '有余票：' + train.trainCode + ' ' + train.seatName : '查询完成，所选席别暂无余票');
        } catch (error) {
            UIModule.log('查询失败：' + error.message, 'error');
        } finally {
            button.disabled = UIModule.getIsRunning();
        }
    }

    function schedule(config, now = Date.now()) {
        const { startTime, duration, trainDate } = config;
        const start = startTime ? Date.parse(startTime + '+08:00') : now;
        if (!Number.isFinite(start) || start < now) throw new Error('开售时间已过或无效，请重新设置');
        if (start >= Date.parse(trainDate + 'T00:00:00+08:00') + 86400000) {
            throw new Error('开售日期不能晚于出发日期');
        }
        if (!Number.isInteger(duration) || duration < 1 || duration > 60) {
            throw new Error('查票时长请填 1 至 60 的整数');
        }
        return { start, end: start + duration * 60000 };
    }

    function stopTask() {
        ++generation;
        cancelWait?.();
    }

    // 每次唤醒重新核对绝对时间，避免长定时器溢出或系统休眠后补下单。
    async function waitUntil(target, active) {
        while (active() && Date.now() < target) {
            await new Promise(resolve => {
                const timer = setTimeout(done, Math.min(target - Date.now(), 86400000));
                function done() {
                    clearTimeout(timer);
                    cancelWait = undefined;
                    resolve();
                }
                cancelWait = done;
            });
        }
    }

    async function startTask(config) {
        const id = ++generation;
        const current = () => generation === id && UIModule.getIsRunning();
        try {
            const timing = schedule(config);
            if (!navigator.locks) throw new Error('无法检查重复任务，请在 Chrome 官网购票页重试');
            await navigator.locks.request('ticket-helper-single-order', {ifAvailable:true}, async lock => {
                if (!current()) return;
                if (!lock) throw new Error('另一标签页已有任务，未重复启动');
                await executeTask(config, id, timing);
            });
        } catch (error) {
            if (current()) finish(error.message);
        }
    }

    function finish(message) {
        UIModule.stop();
        UIModule.status(message);
        UIModule.log(message, 'warn');
    }

    async function verifyOrder(train) {
        try {
            return await NetworkModule.incomplete(train);
        } catch {
            return 'unknown';
        }
    }

    const orderHints = {
        matched:'查到同日同车次同区间未完成订单，请核对乘车人、席位和付款倒计时',
        other:'有未完成订单，尚未确认是否为本次车票',
        pending:'有排队记录，尚未确认锁座',
        empty:'暂未查到未完成订单',
        unknown:'官网订单状态无法确认'
    };

    async function executeTask(config, id, timing = schedule(config)) {
        const active = () => id === generation && UIModule.getIsRunning();
        const {start, end} = timing;
        const inWindow = () => active() && Date.now() >= start && Date.now() < end;
        try {
            if (!active()) return;
            if (config.startTime) {
                const label = '等待 ' + config.startTime.replace('T',' ') + '（北京时间） · ' + config.trainCodes.join(' → ');
                UIModule.status(label);
                UIModule.log(label);
                await waitUntil(start - 30000, active);
            }
            if (!active()) return;
            if (Date.now() >= end) return finish('已错过查票时段，未提交订单');
            UIModule.status('正在检查官网配置和登录状态');
            const [prepared, loggedIn] = await Promise.all([
                NetworkModule.queryPath(config.trainDate).catch(error => {
                    // 跨午夜开售时，官网可能尚未切换预售日期。
                    if (Date.now() < start && error.message.includes('官网可查日期')) return null;
                    throw error;
                }),
                NetworkModule.checkLoginStatus()
            ]);
            if (!active()) return;
            if (!loggedIn) throw new Error('无法确认登录，请在官网重新登录后再启动');
            if (Date.now() < start) {
                UIModule.status('登录检查通过，等待北京时间 ' + config.startTime);
                await waitUntil(start, active);
            }
            if (!active()) return;
            if (!inWindow()) return finish('已错过查票时段，未提交订单');
            let path = prepared || await NetworkModule.queryPath(config.trainDate);
            const unavailable = new Set();
            let count = 0, queryFailures = 0, retriedOrder = false;
            while (inWindow()) {
                UIModule.status('正在查询第 ' + (++count) + ' 次 · ' + config.trainCodes.join(' → '));
                const trainCodes = config.trainCodes.filter(code => !unavailable.has(code));
                let train;
                try {
                    train = await lookup({...config,trainCodes}, path, true);
                    queryFailures = 0;
                } catch (error) {
                    if (!inWindow()) break;
                    if (!error.transient || queryFailures >= 2) throw error;
                    const seconds = ++queryFailures * 3;
                    UIModule.log('查询余票 · ' + error.message + '，' + seconds + ' 秒后再查', 'warn');
                    await waitUntil(Math.min(end, Date.now() + seconds * 1000), active);
                    continue;
                }
                if (!inWindow()) break;
                if (!train) {
                    unavailable.clear();
                    if (count === 1) UIModule.log('尚未匹配，继续等待余票');
                    await waitUntil(Math.min(end, Date.now() + 2000), active);
                    continue;
                }
                const label = train.trainCode + ' ' + train.seatName;
                UIModule.status('正在尝试预订 ' + label);
                UIModule.log('正在尝试预订 ' + label);
                // 串行提交，只有明确缺票且尚未发出确认请求才尝试备选。
                const result = await OrderLogicModule.executeOrderSequence(train, config.passengers, inWindow);
                if (!active()) return;
                if (result.soldOut) {
                    UIModule.log(label + ' 余票不足，重新检查其他车次', 'warn');
                    unavailable.add(train.trainCode.toUpperCase());
                    if (unavailable.size >= config.trainCodes.length) {
                        unavailable.clear();
                        await waitUntil(Math.min(end, Date.now() + 2000), active);
                    }
                    continue;
                }
                const reason = result.queued ? label + ' 排队请求已受理' : result.error;
                UIModule.log(reason, 'warn');
                UIModule.status('核对官网未完成订单中…');
                const state = await verifyOrder(train);
                if (!active()) return;
                if (result.retryable && !result.confirmationSent && !result.queued &&
                    state === 'empty' && !retriedOrder && end - Date.now() > 3000) {
                    retriedOrder = true;
                    UIModule.log('尚未确认入队，3 秒后复查登录和订单，仅重试一次', 'warn');
                    await waitUntil(Date.now() + 3000, active);
                    if (!inWindow()) break;
                    if (!await NetworkModule.checkLoginStatus()) throw new Error('请重新登录，已停止重试');
                    if (!inWindow()) break;
                    const again = await verifyOrder(train);
                    if (!active()) return;
                    if (again !== 'empty') return finish(orderHints[again] + '，请核对官网订单');
                    if (!inWindow()) break;
                    path = await NetworkModule.queryPath(config.trainDate);
                    continue;
                }
                const phase = result.queued ? reason : (result.confirmationSent
                    ? '入队结果未知 · ' : '尚未提交入队确认 · ') + reason;
                return finish(phase + '。' + orderHints[state] + '，请核对官网订单');
            }
            if (active()) finish('查票时段结束，未提交订单');
        } catch (error) {
            if (active()) finish('任务中止：' + error.message);
        }
    }

    // 启动 UI
    window.addEventListener('pagehide', () => {
        if (UIModule.getIsRunning()) UIModule.stop();
    });
    setTimeout(() => {
        UIModule.init(startTask, stopTask);
        fetchStationMap(); // 启动时自动获取站点简码
    }, 1000);

})();
