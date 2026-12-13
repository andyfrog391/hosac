import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(viewport={"width":1340,"height":800})
        errs=[]; cons=[]
        pg.on("pageerror", lambda e: errs.append(str(e)[:200]))
        pg.on("console", lambda m: cons.append(m.text[:160]) if m.type=="error" else None)
        await pg.route("**/*", lambda r: r.continue_() if "localhost" in r.request.url else r.abort())
        await pg.goto("http://localhost:8765/index.html")
        await pg.wait_for_timeout(8000)
        for cat in ["emergency","traffic"]:
            pass
        # open overlays via clicking slots
        for sel in ['#alert-slot-local','#alert-slot-severn']:
            try:
                await pg.click(sel, timeout=2000); await pg.wait_for_timeout(1500)
                await pg.keyboard.press("Escape"); await pg.wait_for_timeout(500)
            except Exception as e: errs.append("click "+sel+" "+str(e)[:80])
        await pg.wait_for_timeout(3000)
        print("PAGEERRORS", len(errs)); [print(" ",e) for e in errs]
        uniq = sorted(set(c for c in cons if "Failed to load resource" not in c))
        print("CONSOLE", len(uniq)); [print(" ",c) for c in uniq[:20]]
        await b.close()
asyncio.run(main())
