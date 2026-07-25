const ORDERS_PAGE_PATTERN = /^https:\/\/mobile\.yangkeduo\.com\/orders\.html(?:[?#].*)?$/;
const CHINA_TIME_ZONE = "Asia/Shanghai";

const form = document.getElementById("exportForm");
const startDateInput = document.getElementById("startDate");
const endDateInput = document.getElementById("endDate");
const statusFilterInput = document.getElementById("statusFilter");
const exportButton = document.getElementById("exportButton");
const statusElement = document.getElementById("status");

initDefaultDates();

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  try {
    setBusy(true);
    setStatus("正在读取订单列表...");

    const tab = await getActiveTab();
    if (!tab?.id || !ORDERS_PAGE_PATTERN.test(tab.url || "")) {
      throw new Error("请先打开拼多多移动端订单列表页。");
    }

    const range = buildDateRange(startDateInput.value, endDateInput.value);
    if (range.startEpoch && range.endEpoch && range.startEpoch > range.endEpoch) {
      throw new Error("开始日期不能晚于结束日期。");
    }

    const orders = await collectOrdersFromPage(tab.id, range);
    const statusFilter = statusFilterInput.value;
    const rows = buildExportRows(orders, range, statusFilter);
    if (rows.length === 0) {
      throw new Error("当前日期范围和订单状态下没有可导出的订单。");
    }

    const csv = toCsv(rows);
    const filename = buildFilename(startDateInput.value, endDateInput.value, statusFilter);
    await downloadCsv(csv, filename);
    setStatus(`导出完成：${rows.length} 条订单。`, "success");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), "error");
  } finally {
    setBusy(false);
  }
});

function initDefaultDates() {
  const today = getChinaDateParts(new Date());
  const previousMonth = today.month === 1 ? 12 : today.month - 1;
  const previousMonthYear = today.month === 1 ? today.year - 1 : today.year;
  const lastDay = new Date(Date.UTC(previousMonthYear, previousMonth, 0)).getUTCDate();
  const startDate = `${previousMonthYear}-${pad2(previousMonth)}-01`;
  const endDate = `${previousMonthYear}-${pad2(previousMonth)}-${pad2(lastDay)}`;

  startDateInput.value = startDate;
  endDateInput.value = endDate;
}

function getChinaDateParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CHINA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day)
  };
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function buildDateRange(startDate, endDate) {
  return {
    startEpoch: startDate ? Math.floor(Date.parse(`${startDate}T00:00:00+08:00`) / 1000) : null,
    endEpoch: endDate ? Math.floor(Date.parse(`${endDate}T23:59:59+08:00`) / 1000) : null
  };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function collectOrdersFromPage(tabId, range) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [range],
    func: async (dateRange) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const byOrderSn = new Map();
      let olderThanRangeRounds = 0;

      const decimalAmount = (value) => {
        if (value === null || value === undefined || value === "") {
          return "";
        }

        if (typeof value === "number") {
          return (value / 100).toFixed(2).replace(/\.?0+$/, "");
        }

        return String(value);
      };

      const normalizeOrder = (order) => {
        const orderSn = order.orderSn ?? order.order_sn;
        const orderGoods = order.orderGoods ?? order.order_goods ?? [];

        return {
          orderSn,
          orderStatusPrompt: order.orderStatusPrompt ?? order.order_status_prompt ?? "",
          orderTime: order.orderTime ?? order.order_time ?? 0,
          orderAmount: decimalAmount(order.orderAmount ?? order.order_amount),
          displayAmount: order.displayAmount ?? order.display_amount,
          orderGoods: Array.isArray(orderGoods)
            ? orderGoods.map((goods) => ({
                goodsName: goods?.goodsName ?? goods?.goods_name ?? "",
                spec: goods?.spec ?? "",
                goodsNumber: goods?.goodsNumber ?? goods?.goods_number ?? 1
              }))
            : []
        };
      };

      const rememberOrders = (orders) => {
        for (const order of orders) {
          const normalized = normalizeOrder(order);
          if (normalized.orderSn) {
            byOrderSn.set(normalized.orderSn, normalized);
          }
        }
      };

      const readInitialOrders = () => {
        const orders = window.rawData?.ordersStore?.orders;
        if (!Array.isArray(orders)) {
          throw new Error("未找到订单数据，请确认当前是拼多多订单列表页。");
        }

        rememberOrders(orders);
        return orders;
      };

      const getOldestOrder = () => {
        return Array.from(byOrderSn.values())
          .filter((order) => Number(order.orderTime || 0))
          .sort((left, right) => Number(left.orderTime || 0) - Number(right.orderTime || 0))[0];
      };

      const fetchNextOrders = async (offset) => {
        const response = await fetch("/proxy/api/api/aristotle/order_list_v3?is_back=1", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json;charset=UTF-8"
          },
          body: JSON.stringify({
            type: "all",
            page: 1,
            origin_host_name: location.hostname,
            scene: "order_list_h5",
            page_from: 0,
            front_env: 1,
            pay_front_supports: [],
            size: 10,
            offset
          })
        });

        if (!response.ok) {
          throw new Error(`订单分页接口请求失败：${response.status}`);
        }

        const data = await response.json();
        if (!Array.isArray(data.orders)) {
          throw new Error("订单分页接口没有返回订单列表。");
        }

        return data;
      };

      readInitialOrders();

      let offset = getOldestOrder()?.orderSn || "";
      for (let round = 0; round < 200 && offset; round += 1) {
        const beforeSize = byOrderSn.size;
        const data = await fetchNextOrders(offset);
        rememberOrders(data.orders);

        const oldest = getOldestOrder();
        if (dateRange.startEpoch && oldest?.orderTime && Number(oldest.orderTime) < dateRange.startEpoch) {
          olderThanRangeRounds += 1;
        } else {
          olderThanRangeRounds = 0;
        }

        if (data.orders.length === 0 || byOrderSn.size === beforeSize || olderThanRangeRounds >= 2) {
          break;
        }

        offset = data.offset || normalizeOrder(data.orders.at(-1)).orderSn || "";
        await sleep(150);
      }

      return Array.from(byOrderSn.values());
    }
  });

  if (!Array.isArray(result)) {
    throw new Error("读取订单数据失败。");
  }

  return result;
}

function buildExportRows(orders, range, statusFilter) {
  return orders
    .filter((order) => isOrderInRange(order, range))
    .filter((order) => isOrderStatusMatched(order, statusFilter))
    .sort((left, right) => Number(right.orderTime || 0) - Number(left.orderTime || 0))
    .map((order) => ({
      "订单号": stringify(order.orderSn),
      "订单状态": stringify(order.orderStatusPrompt),
      "下单日期": formatOrderDate(order.orderTime),
      "商品内容": formatGoodsContent(order.orderGoods),
      "实付金额": formatPaidAmount(order)
    }));
}

function isOrderInRange(order, range) {
  const orderTime = Number(order?.orderTime || 0);
  if (!orderTime) {
    return false;
  }

  if (range.startEpoch && orderTime < range.startEpoch) {
    return false;
  }

  if (range.endEpoch && orderTime > range.endEpoch) {
    return false;
  }

  return true;
}

function isOrderStatusMatched(order, statusFilter) {
  if (!statusFilter) {
    return true;
  }

  return stringify(order?.orderStatusPrompt) === statusFilter;
}

function formatOrderDate(epochSeconds) {
  const date = new Date(Number(epochSeconds) * 1000);
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: CHINA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(date);

  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
}

function formatGoodsContent(orderGoods) {
  if (!Array.isArray(orderGoods) || orderGoods.length === 0) {
    return "";
  }

  return orderGoods
    .map((goods) => {
      const name = stringify(goods.goodsName);
      const spec = stringify(goods.spec);
      const quantity = Number(goods.goodsNumber || 0) || 1;
      return spec ? `${name}【${spec}】x${quantity}` : `${name}x${quantity}`;
    })
    .join("、");
}

function formatPaidAmount(order) {
  if (order.orderAmount !== null && order.orderAmount !== undefined && order.orderAmount !== "") {
    return stringify(order.orderAmount);
  }

  const displayAmount = Number(order.displayAmount);
  if (Number.isFinite(displayAmount)) {
    return (displayAmount / 100).toFixed(2).replace(/\.?0+$/, "");
  }

  return "";
}

function toCsv(rows) {
  const headers = ["订单号", "订单状态", "下单日期", "商品内容", "实付金额"];
  const lines = [
    headers.join(","),
    ...rows.map((row) => headers.map((header) => escapeCsvCell(row[header])).join(","))
  ];

  return `\ufeff${lines.join("\r\n")}`;
}

function escapeCsvCell(value) {
  const text = stringify(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll("\"", "\"\"")}"`;
  }

  return text;
}

function stringify(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function buildFilename(startDate, endDate, statusFilter) {
  const start = startDate || "all";
  const end = endDate || "all";
  const status = statusFilter ? sanitizeFilenamePart(statusFilter) : "all_status";
  return `pdd_orders_${status}_${start}_${end}.csv`;
}

function sanitizeFilenamePart(value) {
  return stringify(value).replace(/[\\/:*?"<>|]/g, "_");
}

async function downloadCsv(csv, filename) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  try {
    await chrome.downloads.download({
      url,
      filename,
      saveAs: true
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function setBusy(isBusy) {
  exportButton.disabled = isBusy;
}

function setStatus(message, type = "") {
  statusElement.textContent = message;
  statusElement.className = type ? `status ${type}` : "status";
}
