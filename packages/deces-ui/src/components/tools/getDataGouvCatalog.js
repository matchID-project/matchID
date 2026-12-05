import { dataGouvCatalog } from './stores.js';

let myDataGouvCatalog;

let loading = false;

let c = dataGouvCatalog.subscribe((value) => { myDataGouvCatalog = value });

const dataGouvCatalogURL = '__DATAGOUV_CATALOG_URL__';
// The proxy only resolves a resource identifier (it rewrites to
// /fr/datasets/r/<id>), so the download URL is built from the id, not from the
// resource URL.
const dataGouvProxyPath = '__DATAGOUV_PROXY_PATH__';
const dataGouvRewrite = {
    title: [/deces-(.*).txt/,'$1']
};


export default async function getDataGouvCatalog() {
    if (myDataGouvCatalog) {
      return myDataGouvCatalog;
    }
    if (loading) { return };
    loading = true;
    const response = await fetch(dataGouvCatalogURL, {
      method: "GET"
    });
    if (response.status >= 300) {
        return null;
    } else {
        let json = await response.json();
        let resources = json.resources;
        if (resources) {
            let catalog = {};
            resources.map(r => {
                if (r.id && r.title) {
                    catalog[r.title.replace(dataGouvRewrite.title[0],dataGouvRewrite.title[1])] = `${dataGouvProxyPath}/${r.id}`
                }
            });
            await dataGouvCatalog.update(v => catalog);
            return myDataGouvCatalog;
        } else {
            return null;
        }
    }
    loading = false;
};