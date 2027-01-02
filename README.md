html
<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:0f172a,100:1e293b&height=220&section=header&text=Scrapex&fontSize=72&fontColor=ffffff&animation=fadeIn&fontAlignY=40&desc=A%20modular%20collection%20of%20website%20scrapers&descAlignY=60&descSize=16" />

<br/>

**A modular collection of website scrapers and data extraction tools.**

<br/>

<img src="https://readme-typing-svg.demolab.com?font=Fira+Code&weight=600&size=20&pause=1000&color=58A6FF&center=true&vCenter=true&width=600&lines=Lightweight+scraping+toolkit;Modular+%26+reusable+scripts;Built+for+Termux+%26+Node.js;Consistent+JSON+output" alt="Typing SVG" />

<br/><br/>

![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Termux](https://img.shields.io/badge/Termux-000000?style=for-the-badge&logo=android&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)

<br/>

[![GitHub](https://img.shields.io/badge/GitHub-Xvlovers-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Xvlovers)

</div>

---

## ✦ About

**Scrapex** is a JavaScript-based toolkit containing various website scrapers designed to extract, parse, and process publicly accessible web data through simple and reusable scripts.

Built for developers who need lightweight, flexible, and practical scraping utilities.

---

## ✦ Features

<table>
<tr>
<td width="50%">

**Multi-Website Support**
Separate scrapers for different platforms.

**Modular Architecture**
Each scraper operates independently.

**Lightweight**
Simple execution without unnecessary dependencies.

</td>
<td width="50%">

**Structured Output**
Consistent JSON output across all scrapers.

**Easy Integration**
Reuse scraper modules in other projects.

**Termux Friendly**
Compatible with Node.js on Android.

</td>
</tr>
</table>

---

## ✦ Project Structure



Scrapex/
├── stalk/
├── search/
├── streaming/
├── ecommerce/
├── upload/
├── package.json
├── LICENSE
└── README.md



---

## ✦ Requirements

| Tool | Version |
|------|---------|
| Node.js | 18+ |
| npm | latest |

---

## ✦ Installation

bash
git clone https://github.com/Xvlovers/Scrapex.git
cd Scrapex
npm install


---

✦ Usage

Run any scraper directly:

bash
node <category>/<scraper>.js <args>


Each scraper has its own arguments and output structure. Refer to the corresponding source file for usage instructions.

---

✦ Supported Platforms

Platform Scraper Status
TikTok (stalk) stalk/ttstalk.js ✅ Available
Instagram (stalk) stalk/igstalk.js ✅ Available
Roblox (stalk) stalk/robloxstalk.js ✅ Available
Minecraft (stalk) stalk/mcstalk.js ✅ Available
Pinterest (search) search/pinterest-search.js ✅ Available
TikTok (search) search/tiktok-search.js ✅ Available
Pixiv (search) search/pixiv-search.js ✅ Available
X (stalk) stalk/xstalk.js ✅ Available
Donghive (streaming) streaming/donghive.js ✅ Available
Snow Stone Store (products) ecommerce/snowstone-products.js ✅ Available
Catbox (upload) upload/catbox-upload.js ✅ Available
Litterbox (upload) upload/litterbox-upload.js ✅ Available
Tmpfiles (upload) upload/tmpfiles-upload.js ✅ Available

This list will be updated as new scrapers are added.

---

✦ Output Format

All scrapers return consistent JSON output.

---

✦ Development

Contributions, improvements, and bug reports are welcome.

When adding a new scraper:

· Keep the implementation independent.
· Use CommonJS.
· Include proper error handling.
· Follow the existing output format.

---

✦ Disclaimer

This project is intended for educational purposes, research, and legitimate data extraction.

· Respect website terms of service.
· Follow applicable privacy and data protection laws.
· Do not use this project to access private or restricted information.
· Respect rate limits and website security mechanisms.

Users are responsible for how they use this software.

---

<div align="center">

✦ Author

Xvlovers

https://img.shields.io/badge/GitHub-Xvlovers-181717?style=for-the-badge&logo=github&logoColor=white

<br/>

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:0f172a,100:1e293b&height=120&section=footer" />

<sub>Built with JavaScript by <b>Xvlovers</b></sub>

</div>
