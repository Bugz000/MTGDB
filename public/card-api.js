'use strict';

function createCardApi(fetchImpl) {
    async function request(url, options = {}) {
        const response = await fetchImpl(url, options);
        return { response, data: await response.json() };
    }

    return {
        search(query, page, { signal } = {}) {
            const params = new URLSearchParams({ q: query, page: String(page) });
            return request('./api/search?' + params.toString(), { signal });
        },
        card(scryfallId, { signal, salesLimit } = {}) {
            const query = salesLimit === undefined ? '' : '?sales_limit=' + encodeURIComponent(salesLimit);
            return request('./api/cards/' + encodeURIComponent(scryfallId) + query, { signal });
        },
        cardSales(scryfallId, offset, limit, { signal } = {}) {
            const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
            return request('./api/cards/' + encodeURIComponent(scryfallId) + '/sales?' + query, { signal });
        },
        cardDump(scryfallId, { signal } = {}) {
            return request('./api/cards/' + encodeURIComponent(scryfallId) + '/dump', { signal });
        },
        health({ signal } = {}) {
            return request('./api/health', { cache: 'no-store', ...(signal ? { signal } : {}) });
        },
    };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createCardApi };
} else {
    window.MtgdbCardApi = createCardApi((url, options) => fetch(url, options));
}
