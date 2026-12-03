.pragma library

// 纯 JS 分层布局：longest-path 分层 + 简化重心法排序 +
// 正交折线路由（回边/跨层边走图外侧通道），输出绝对坐标。
// 输入 nodeSizes: { [id]: {w,h} }，labelSizes: [{w,h}] 与 edges 同序。

const NODE_GAP = 36;
const LAYER_GAP = 58;
const ARROW_SIZE = 9;
const DIAGRAM_MARGIN = 6;

function layout(parsed, nodeSizes, labelSizes) {
    const nodes = parsed.nodes || [];
    const edges = parsed.edges || [];
    const count = nodes.length;
    if (count === 0)
        return { width: 0, height: 0, nodes: [], edges: [] };

    const idToIndex = {};
    for (let i = 0; i < count; i++)
        idToIndex[nodes[i].id] = i;

    const sizes = [];
    for (let i = 0; i < count; i++)
        sizes.push(sizeForShape(nodes[i].shape, nodeSizes[nodes[i].id]));

    const edgeList = [];
    for (let i = 0; i < edges.length; i++) {
        const edge = edges[i];
        const from = idToIndex[edge.from];
        const to = idToIndex[edge.to];
        if (from === undefined || to === undefined)
            continue;
        edgeList.push({
            edgeIndex: i,
            from: from,
            to: to,
            label: edge.label || "",
            style: edge.style || "solid",
            arrowEnd: edge.arrowEnd !== false,
            selfLoop: from === to
        });
    }

    // ---- 图结构 ----
    const outLinks = [];
    const inLinks = [];
    for (let i = 0; i < count; i++) {
        outLinks.push([]);
        inLinks.push([]);
    }
    for (let li = 0; li < edgeList.length; li++) {
        const link = edgeList[li];
        if (link.selfLoop)
            continue;
        outLinks[link.from].push(li);
        inLinks[link.to].push(li);
    }

    // DFS 标记回边；回边不参与分层，布局按 DAG 处理。
    const color = [];
    for (let i = 0; i < count; i++)
        color.push(0);
    const isBackEdge = [];
    for (let i = 0; i < edgeList.length; i++)
        isBackEdge.push(false);

    for (let start = 0; start < count; start++) {
        if (color[start] !== 0)
            continue;
        color[start] = 1;
        const stack = [{ v: start, next: 0 }];
        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            const links = outLinks[frame.v];
            if (frame.next < links.length) {
                const link = edgeList[links[frame.next]];
                frame.next++;
                if (link.selfLoop)
                    continue;
                if (color[link.to] === 1) {
                    isBackEdge[links[frame.next - 1]] = true;
                } else if (color[link.to] === 0) {
                    color[link.to] = 1;
                    stack.push({ v: link.to, next: 0 });
                }
            } else {
                color[frame.v] = 2;
                stack.pop();
            }
        }
    }

    const dagOut = [];
    const dagIn = [];
    const indegree = [];
    for (let i = 0; i < count; i++) {
        dagOut.push([]);
        dagIn.push([]);
        indegree.push(0);
    }
    for (let li = 0; li < edgeList.length; li++) {
        const link = edgeList[li];
        if (link.selfLoop || isBackEdge[li])
            continue;
        dagOut[link.from].push(link.to);
        dagIn[link.to].push(link.from);
        indegree[link.to]++;
    }

    // longest-path 分层（Kahn 拓扑序）
    const layer = [];
    for (let i = 0; i < count; i++)
        layer.push(0);
    const queue = [];
    for (let i = 0; i < count; i++) {
        if (indegree[i] === 0)
            queue.push(i);
    }
    let queueIndex = 0;
    while (queueIndex < queue.length) {
        const v = queue[queueIndex];
        queueIndex++;
        const targets = dagOut[v];
        for (let i = 0; i < targets.length; i++) {
            const w = targets[i];
            if (layer[w] < layer[v] + 1)
                layer[w] = layer[v] + 1;
            indegree[w]--;
            if (indegree[w] === 0)
                queue.push(w);
        }
    }

    const direction = parsed.direction || "TD";
    const vertical = direction !== "LR" && direction !== "RL";
    let maxLayer = 0;
    for (let i = 0; i < count; i++) {
        if (layer[i] > maxLayer)
            maxLayer = layer[i];
    }
    if (direction === "BT" || direction === "RL") {
        for (let i = 0; i < count; i++)
            layer[i] = maxLayer - layer[i];
    }

    const layers = [];
    for (let l = 0; l <= maxLayer; l++)
        layers.push([]);
    for (let i = 0; i < count; i++)
        layers[layer[i]].push(i);

    // ---- 重心法排序 ----
    const position = [];
    for (let i = 0; i < count; i++)
        position.push(0);

    function refreshPositions() {
        for (let l = 0; l <= maxLayer; l++) {
            const list = layers[l];
            for (let i = 0; i < list.length; i++)
                position[list[i]] = i;
        }
    }

    function sortLayer(layerIndex, useIncoming) {
        const list = layers[layerIndex];
        if (list.length < 2)
            return;
        const items = [];
        for (let i = 0; i < list.length; i++) {
            const v = list[i];
            const links = useIncoming ? dagIn[v] : dagOut[v];
            let sum = 0;
            let neighbors = 0;
            for (let j = 0; j < links.length; j++) {
                sum += position[links[j]];
                neighbors++;
            }
            items.push({
                v: v,
                key: neighbors > 0 ? sum / neighbors : position[v],
                order: i
            });
        }
        items.sort(function (a, b) {
            if (a.key !== b.key)
                return a.key - b.key;
            return a.order - b.order;
        });
        for (let i = 0; i < items.length; i++)
            list[i] = items[i].v;
    }

    refreshPositions();
    for (let iteration = 0; iteration < 4; iteration++) {
        if (iteration % 2 === 0) {
            for (let l = 1; l <= maxLayer; l++) {
                sortLayer(l, true);
                refreshPositions();
            }
        } else {
            for (let l = maxLayer - 1; l >= 0; l--) {
                sortLayer(l, false);
                refreshPositions();
            }
        }
    }

    // ---- 层内/层间坐标 ----
    const boxes = [];
    for (let i = 0; i < count; i++)
        boxes.push({ x: 0, y: 0, w: sizes[i].w, h: sizes[i].h });

    const rowTops = [];
    const rowBottoms = [];
    const colLefts = [];
    const colRights = [];
    let naturalWidth = 0;
    let naturalHeight = 0;

    if (vertical) {
        const rowHeights = [];
        const rowWidths = [];
        let maxRowWidth = 0;
        for (let l = 0; l <= maxLayer; l++) {
            const list = layers[l];
            let width = 0;
            let height = 0;
            for (let i = 0; i < list.length; i++) {
                const size = sizes[list[i]];
                width += size.w;
                if (size.h > height)
                    height = size.h;
            }
            if (list.length > 1)
                width += NODE_GAP * (list.length - 1);
            rowHeights.push(height);
            rowWidths.push(width);
            if (width > maxRowWidth)
                maxRowWidth = width;
        }

        let y = 0;
        for (let l = 0; l <= maxLayer; l++) {
            rowTops.push(y);
            rowBottoms.push(y + rowHeights[l]);
            const list = layers[l];
            let x = (maxRowWidth - rowWidths[l]) / 2;
            for (let i = 0; i < list.length; i++) {
                const v = list[i];
                const size = sizes[v];
                boxes[v].x = Math.round(x);
                boxes[v].y = Math.round(y + (rowHeights[l] - size.h) / 2);
                x += size.w + NODE_GAP;
            }
            y += rowHeights[l] + LAYER_GAP;
        }
        naturalWidth = maxRowWidth;
        naturalHeight = y - LAYER_GAP;
    } else {
        const colWidths = [];
        const colHeights = [];
        let maxColHeight = 0;
        for (let l = 0; l <= maxLayer; l++) {
            const list = layers[l];
            let width = 0;
            let height = 0;
            for (let i = 0; i < list.length; i++) {
                const size = sizes[list[i]];
                height += size.h;
                if (size.w > width)
                    width = size.w;
            }
            if (list.length > 1)
                height += NODE_GAP * (list.length - 1);
            colWidths.push(width);
            colHeights.push(height);
            if (height > maxColHeight)
                maxColHeight = height;
        }

        let x = 0;
        for (let l = 0; l <= maxLayer; l++) {
            colLefts.push(x);
            colRights.push(x + colWidths[l]);
            const list = layers[l];
            let y = (maxColHeight - colHeights[l]) / 2;
            for (let i = 0; i < list.length; i++) {
                const v = list[i];
                const size = sizes[v];
                boxes[v].x = Math.round(x + (colWidths[l] - size.w) / 2);
                boxes[v].y = Math.round(y);
                y += size.h + NODE_GAP;
            }
            x += colWidths[l] + LAYER_GAP;
        }
        naturalWidth = x - LAYER_GAP;
        naturalHeight = maxColHeight;
    }

    let maxRight = 0;
    let maxBottom = 0;
    for (let i = 0; i < count; i++) {
        if (boxes[i].x + boxes[i].w > maxRight)
            maxRight = boxes[i].x + boxes[i].w;
        if (boxes[i].y + boxes[i].h > maxBottom)
            maxBottom = boxes[i].y + boxes[i].h;
    }

    // ---- 边路由 ----
    const routes = [];
    let gutterLane = 0;
    let loopLane = 0;
    let sameLayerLane = 0;

    function routeSelfLoop(box) {
        const x1 = box.x + box.w;
        const y1 = box.y + box.h * 0.34;
        const y2 = box.y + box.h * 0.72;
        const outX = x1 + 26 + loopLane * 12;
        loopLane++;
        return [
            { x: x1, y: y1 },
            { x: outX, y: y1 },
            { x: outX, y: y2 },
            { x: x1, y: y2 }
        ];
    }

    function routeLink(link, isBack) {
        const a = boxes[link.from];
        const b = boxes[link.to];
        const la = layer[link.from];
        const lb = layer[link.to];

        if (link.selfLoop)
            return routeSelfLoop(a);

        if (vertical) {
            // 非环的相邻层边按几何方向直连（BT 时为向上）。
            if (Math.abs(lb - la) === 1 && !isBack) {
                const edgeGoesDown = b.y > a.y;
                const sx = a.x + a.w / 2;
                const tx = b.x + b.w / 2;
                const startY = edgeGoesDown ? a.y + a.h : a.y;
                const endY = edgeGoesDown ? b.y : b.y + b.h;
                const midY = (startY + endY) / 2;
                if (Math.abs(sx - tx) < 0.75) {
                    return [
                        { x: sx, y: startY },
                        { x: sx, y: endY }
                    ];
                }
                return [
                    { x: sx, y: startY },
                    { x: sx, y: midY },
                    { x: tx, y: midY },
                    { x: tx, y: endY }
                ];
            }

            const goingDown = lb > la;
            const sx = a.x + a.w * 0.72;
            const tx = b.x + b.w * 0.72;

            // 同层边：从行下方的空隙绕一个 U 形。
            if (lb === la) {
                const gapY = rowBottoms[la] + LAYER_GAP / 2 + sameLayerLane * 10;
                sameLayerLane++;
                return [
                    { x: sx, y: a.y + a.h },
                    { x: sx, y: gapY },
                    { x: tx, y: gapY },
                    { x: tx, y: b.y + b.h }
                ];
            }

            const gutterX = maxRight + 30 + gutterLane * 14;
            gutterLane++;
            const sourceGapY = rowBottoms[la] + LAYER_GAP / 2;

            // 跨层正向边：源行下方出，目标行上方入。
            if (goingDown) {
                const targetGapY = rowTops[lb] - LAYER_GAP / 2;
                return [
                    { x: sx, y: a.y + a.h },
                    { x: sx, y: sourceGapY },
                    { x: gutterX, y: sourceGapY },
                    { x: gutterX, y: targetGapY },
                    { x: tx, y: targetGapY },
                    { x: tx, y: b.y }
                ];
            }

            // 回边：源行下方出，绕图右侧，目标行下方入（箭头向上）。
            const targetGapY = rowBottoms[lb] + LAYER_GAP / 2;
            return [
                { x: sx, y: a.y + a.h },
                { x: sx, y: sourceGapY },
                { x: gutterX, y: sourceGapY },
                { x: gutterX, y: targetGapY },
                { x: tx, y: targetGapY },
                { x: tx, y: b.y + b.h }
            ];
        }

        // 非环的相邻层边按几何方向直连（RL 时为向左）。
        if (Math.abs(lb - la) === 1 && !isBack) {
            const edgeGoesRight = b.x > a.x;
            const sy = a.y + a.h / 2;
            const ty = b.y + b.h / 2;
            const startX = edgeGoesRight ? a.x + a.w : a.x;
            const endX = edgeGoesRight ? b.x : b.x + b.w;
            const midX = (startX + endX) / 2;
            if (Math.abs(sy - ty) < 0.75) {
                return [
                    { x: startX, y: sy },
                    { x: endX, y: sy }
                ];
            }
            return [
                { x: startX, y: sy },
                { x: midX, y: sy },
                { x: midX, y: ty },
                { x: endX, y: ty }
            ];
        }

        const goingRight = lb > la;

        // 同层边：从本列右侧的列间隙绕行。
        if (lb === la) {
            const gapX = colRights[la] + LAYER_GAP / 2 + sameLayerLane * 10;
            sameLayerLane++;
            const sy = a.y + a.h / 2;
            const ty = b.y + b.h / 2;
            return [
                { x: a.x + a.w, y: sy },
                { x: gapX, y: sy },
                { x: gapX, y: ty },
                { x: b.x + b.w, y: ty }
            ];
        }

        const gutterY = maxBottom + 30 + gutterLane * 14;
        gutterLane++;
        const sy = a.y + a.h / 2;
        const ty = b.y + b.h * 0.72;

        if (goingRight) {
            // 跨层正向边：源列右侧出，目标列左侧入。
            const sourceGapX = colRights[la] + LAYER_GAP / 2;
            const targetGapX = colLefts[lb] - LAYER_GAP / 2;
            return [
                { x: a.x + a.w, y: sy },
                { x: sourceGapX, y: sy },
                { x: sourceGapX, y: gutterY },
                { x: targetGapX, y: gutterY },
                { x: targetGapX, y: ty },
                { x: b.x, y: ty }
            ];
        }

        // 回边：源列左侧出，绕图下方，目标列右侧入（箭头向左）。
        const sourceGapX = colLefts[la] - LAYER_GAP / 2;
        const targetGapX = colRights[lb] + LAYER_GAP / 2;
        return [
            { x: a.x, y: sy },
            { x: sourceGapX, y: sy },
            { x: sourceGapX, y: gutterY },
            { x: targetGapX, y: gutterY },
            { x: targetGapX, y: ty },
            { x: b.x + b.w, y: ty }
        ];
    }

    for (let li = 0; li < edgeList.length; li++) {
        const link = edgeList[li];
        const points = routeLink(link, isBackEdge[li]);
        routes.push({
            link: link,
            points: points,
            arrowPoints: link.arrowEnd ? arrowTriangle(points, ARROW_SIZE) : [],
            label: link.label,
            labelWidth: 0,
            labelHeight: 0,
            labelRect: null
        });
    }

    // ---- 边标签：沿折线弧长找不压节点的位置 ----
    const placedLabelRects = [];

    function nodeRect(v) {
        return boxes[v];
    }

    function overlapsAnyNode(rect) {
        for (let i = 0; i < count; i++) {
            const box = nodeRect(i);
            if (rect.x < box.x + box.w + 3 && rect.x + rect.w > box.x - 3
                && rect.y < box.y + box.h + 3 && rect.y + rect.h > box.y - 3)
                return true;
        }
        return false;
    }

    function overlapsAnyLabel(rect) {
        for (let i = 0; i < placedLabelRects.length; i++) {
            const other = placedLabelRects[i];
            if (rect.x < other.x + other.w + 4 && rect.x + rect.w > other.x - 4
                && rect.y < other.y + other.h + 4 && rect.y + rect.h > other.y - 4)
                return true;
        }
        return false;
    }

    const labelFractions = [0.5, 0.36, 0.64, 0.22, 0.78, 0.1, 0.9];

    for (let ri = 0; ri < routes.length; ri++) {
        const route = routes[ri];
        if (route.label === "")
            continue;
        const measured = labelSizes[route.link.edgeIndex] || { w: route.label.length * 9, h: 16 };
        const width = Math.max(18, Math.ceil(measured.w) + 10);
        const height = Math.max(18, Math.ceil(measured.h) + 4);
        route.labelWidth = width;
        route.labelHeight = height;

        let chosen = null;
        for (let fi = 0; fi < labelFractions.length; fi++) {
            const point = pointAtFraction(route.points, labelFractions[fi]);
            const rect = { x: point.x - width / 2, y: point.y - height / 2, w: width, h: height };
            if (!overlapsAnyNode(rect) && !overlapsAnyLabel(rect)) {
                chosen = rect;
                break;
            }
        }
        if (chosen === null) {
            const point = pointAtFraction(route.points, 0.5);
            chosen = { x: point.x - width / 2, y: point.y - height / 2, w: width, h: height };
        }
        route.labelRect = chosen;
        placedLabelRects.push(chosen);
    }

    // ---- 包围盒与归一化 ----
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    function expand(x, y) {
        if (x < minX)
            minX = x;
        if (y < minY)
            minY = y;
        if (x > maxX)
            maxX = x;
        if (y > maxY)
            maxY = y;
    }

    for (let i = 0; i < count; i++) {
        const box = boxes[i];
        expand(box.x, box.y);
        expand(box.x + box.w, box.y + box.h);
    }
    for (let ri = 0; ri < routes.length; ri++) {
        const route = routes[ri];
        for (let pi = 0; pi < route.points.length; pi++)
            expand(route.points[pi].x, route.points[pi].y);
        for (let ai = 0; ai < route.arrowPoints.length; ai++)
            expand(route.arrowPoints[ai].x, route.arrowPoints[ai].y);
        if (route.labelRect !== null) {
            expand(route.labelRect.x, route.labelRect.y);
            expand(route.labelRect.x + route.labelRect.w, route.labelRect.y + route.labelRect.h);
        }
    }

    const offsetX = DIAGRAM_MARGIN - minX;
    const offsetY = DIAGRAM_MARGIN - minY;
    const width = Math.ceil(maxX - minX + DIAGRAM_MARGIN * 2);
    const height = Math.ceil(maxY - minY + DIAGRAM_MARGIN * 2);

    const outputNodes = [];
    for (let i = 0; i < count; i++) {
        const box = boxes[i];
        outputNodes.push({
            id: nodes[i].id,
            label: nodes[i].label,
            shape: nodes[i].shape,
            x: box.x + offsetX,
            y: box.y + offsetY,
            w: box.w,
            h: box.h
        });
    }

    const outputEdges = [];
    for (let ri = 0; ri < routes.length; ri++) {
        const route = routes[ri];
        const points = [];
        for (let pi = 0; pi < route.points.length; pi++)
            points.push({ x: round2(route.points[pi].x + offsetX), y: round2(route.points[pi].y + offsetY) });
        const arrowPoints = [];
        for (let ai = 0; ai < route.arrowPoints.length; ai++)
            arrowPoints.push({ x: round2(route.arrowPoints[ai].x + offsetX), y: round2(route.arrowPoints[ai].y + offsetY) });
        const labelRect = route.labelRect;
        outputEdges.push({
            points: points,
            arrowPoints: arrowPoints,
            label: route.label,
            labelX: labelRect === null ? 0 : round2(labelRect.x + offsetX + labelRect.w / 2),
            labelY: labelRect === null ? 0 : round2(labelRect.y + offsetY + labelRect.h / 2),
            labelW: labelRect === null ? 0 : labelRect.w,
            labelH: labelRect === null ? 0 : labelRect.h,
            style: route.link.style
        });
    }

    return {
        width: width,
        height: height,
        nodes: outputNodes,
        edges: outputEdges
    };
}

function sizeForShape(shape, text) {
    const tw = text && text.w ? text.w : 40;
    const th = text && text.h ? text.h : 16;
    if (shape === "diamond") {
        return {
            w: Math.max(84, Math.ceil(tw * 2 + 30)),
            h: Math.max(56, Math.ceil(th * 2 + 26))
        };
    }
    if (shape === "circle") {
        const diameter = Math.ceil(2 * Math.sqrt((tw / 2) * (tw / 2) + (th / 2) * (th / 2)) + 20);
        const d = Math.max(56, diameter);
        return { w: d, h: d };
    }
    if (shape === "stadium")
        return { w: Math.max(72, Math.ceil(tw + 40)), h: Math.ceil(th + 22) };
    if (shape === "round")
        return { w: Math.max(64, Math.ceil(tw + 32)), h: Math.ceil(th + 22) };
    return { w: Math.max(56, Math.ceil(tw + 28)), h: Math.ceil(th + 20) };
}

function pointAtFraction(points, fraction) {
    if (points.length === 0)
        return { x: 0, y: 0 };
    if (points.length === 1)
        return { x: points[0].x, y: points[0].y };

    const lengths = [];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        const dx = points[i].x - points[i - 1].x;
        const dy = points[i].y - points[i - 1].y;
        const length = Math.sqrt(dx * dx + dy * dy);
        lengths.push(length);
        total += length;
    }
    if (total <= 0.001)
        return { x: points[points.length - 1].x, y: points[points.length - 1].y };

    let target = total * fraction;
    for (let i = 0; i < lengths.length; i++) {
        if (target <= lengths[i] || i === lengths.length - 1) {
            const ratio = lengths[i] <= 0.001 ? 0 : target / lengths[i];
            return {
                x: points[i].x + (points[i + 1].x - points[i].x) * ratio,
                y: points[i].y + (points[i + 1].y - points[i].y) * ratio
            };
        }
        target -= lengths[i];
    }
    return { x: points[points.length - 1].x, y: points[points.length - 1].y };
}

function arrowTriangle(points, size) {
    if (points.length < 2)
        return [];
    const tip = points[points.length - 1];
    let previous = null;
    for (let i = points.length - 2; i >= 0; i--) {
        const dx = tip.x - points[i].x;
        const dy = tip.y - points[i].y;
        if (Math.sqrt(dx * dx + dy * dy) > 0.5) {
            previous = points[i];
            break;
        }
    }
    if (previous === null)
        return [];

    const dx = tip.x - previous.x;
    const dy = tip.y - previous.y;
    const length = Math.sqrt(dx * dx + dy * dy);
    const ux = dx / length;
    const uy = dy / length;
    const baseX = tip.x - ux * size;
    const baseY = tip.y - uy * size;
    const half = size * 0.48;
    return [
        { x: round2(tip.x), y: round2(tip.y) },
        { x: round2(baseX - uy * half), y: round2(baseY + ux * half) },
        { x: round2(baseX + uy * half), y: round2(baseY - ux * half) }
    ];
}

function round2(value) {
    return Math.round(value * 100) / 100;
}