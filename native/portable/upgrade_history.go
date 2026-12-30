package main

// Reverse deltas of framework files in verified public starter archives.
// Empty means the path did not exist. A release must match as a whole;
// these are not independently interchangeable per-file permissions.
type upgradeRelease struct {
	version string
	before  map[string]string
}

var upgradeHistory = []upgradeRelease{
	{"v0.1.0-alpha.53", map[string]string{
		"AGENTS.md": "62fb58f3ed2ce24a7cbd8ebbeae7811ec19dccd6a36c21c2364bdc9f819766fc",
	}},
	{"v0.1.0-alpha.50", map[string]string{
		"host/watch.mjs": "de329472078afc2120d547805b86ffa41b6d536a5a006ad23fd757710815a431",
	}},
	{"v0.1.0-alpha.49", map[string]string{
		"AGENTS.md":                     "deabb9caeccb3bd77e019999c8ce1cb3cc6548b8d5f77f8f6cc09f35724333a0",
		"native/preview/checks.go":      "61aa97394d84aba797c9a855204201c23b77d10cc00742c112e55ab91eb534ce",
		"native/preview/checks_live.go": "e10ca6ea5c229bd74db35096a9fc6f8d03a0fdec77fe184ef4ae239042555102",
		"native/preview/privacy.go":     "",
		"native/preview/release.go":     "b3dfb32e97ac636aa424e5d59e4dffd63b0c5e1809c440b71c18b68c52944f75",
	}},
	{"v0.1.0-alpha.48", map[string]string{
		"AGENTS.md":                 "b8856d784cdd3d76ce411ceb3d1a61d1b55755014f6acc5b813f5ed122b95a73",
		"host/tools.sh":             "9653c402ef920138919842aa9f9881112777d14ca78e5b08bed2ccf2df39072b",
		"hum":                       "aa7618730a94239701a20829f09bfe99de89f19209bd40647971c311572da25a",
		"native/preview/access.go":  "",
		"native/preview/checks.go":  "90ff72d0ffc72e2643487f39895d2cc9b985b37b6c706e81aba682889da282ec",
		"native/preview/release.go": "",
		"native/preview/run.go":     "dbc192ee807c6ccf4d8300fa28530605aa93bb6cb3b63ab67ba0b95a4b1720e3",
		"native/preview/samples.go": "a94928061b29efe13e0ea44660956ba374fc819bf17beaf937a39c87ad0ea267",
	}},
	{"v0.1.0-alpha.47", map[string]string{
		"AGENTS.md": "a074c0e68791ef4ec5a45c3436383305d6fa2af9cfbbb8eb40c6f24b884b23dc",
		"hum":       "6e2ec28bb595956fbb5e4f8f4e65ac40883c5e168ac71eb6aa115d8e499f17cf",
	}},
	{"v0.1.0-alpha.46", map[string]string{
		"host/format.sh": "96c13dd9af682a711644d6a7d743d2404a2eca06563222161514bad9b641baae",
		"hum":            "eab2050692ba307bd38c2b955db9fb4bd75073286e5594f3e57251c7b7710d0a",
	}},
	{"v0.1.0-alpha.45", map[string]string{
		"AGENTS.md":                      "4f81f45735e81ab6c16a941ae056960e26cf3a3dbdcc21676e4ac074bb146ccf",
		"native/check/advice.go":         "d938255f5a32f9ca5ebab2379c512a813a82e4a4569a87c3868f13ce03e6b17a",
		"native/check/check.go":          "d401de6ed9d1e35764e6ca1b5f1e7d8beefc71bfead5901c63aac2b1fe949db4",
		"native/check/diagnostic.go":     "0107ae03fab49c149a960d303cb15ef00393d074991ee2d2fb18ffb04aec7866",
		"native/preview/checks.go":       "e85743f42d8cc0eb23ba4d85152e45339a542f650ea62f0a698bdc163140334b",
		"native/preview/checks_live.go":  "91a1b58f30e462246e272848c6e5b54c7a548d379f030df8efff0c055a8ac2e6",
		"native/preview/checks_rules.go": "39fefde7d6d917760f5d9fb68f71bcdd75949a1d273e9bac2ac3cb64748a837c",
		"native/preview/diagnostics.go":  "",
		"native/preview/go.mod":          "f46f28fedd7e223dac9a64cf572f74ee47e654bcff9b551d14fd5949f4c022f4",
		"native/preview/run.go":          "aef8dc5c6c9c8d5f5e7ecfadd4221830cd211cbb64587e68811936684e82d6d4",
	}},
	{"v0.1.0-alpha.44", map[string]string{
		"AGENTS.md":             "de6575131435360ae415ef224d316da765c83f90c5e48095efb29b7bddef79d8",
		"host/tools.sh":         "2c1d4e87311e0b9151a2fa9126280e01bbd326dfaa7068256809340a85e43d69",
		"hum":                   "ad5423384a744dc7288165990f11ca42c2441112f85c8d713b69f3ac1cb9c181",
		"native/preview/run.go": "acc2790ca050eebe7b32868dbeafda0ba4a0213e9b06514eb6b7e737efa3f0d4",
	}},
	{"v0.1.0-alpha.43", map[string]string{
		"AGENTS.md":                  "1aa5448f655b96fb922567a42c131a8b37a3e516f94493361f9df25e7c470d01",
		"host/tools.sh":              "0759623aa31e95a73421d225d2d89d58d0f611f01aeb75bc4e67d416a30bec8e",
		"hum":                        "f1d89f42faceeb01df150c76482ce9b3392bd6e0b0fbc4c892f12f408423c019",
		"native/check/advice.go":     "",
		"native/check/check.go":      "",
		"native/check/cmd/main.go":   "",
		"native/check/diagnostic.go": "",
		"native/check/go.mod":        "",
	}},
	{"v0.1.0-alpha.42", map[string]string{
		"AGENTS.md":       "b3f75d74fdaa98c245c65be6bbf8e3d1d74eadf9ecb6e6b79214a8c8bd435dca",
		"host/doctor.mjs": "6861f3cd587cd422bebe730699f0ab51d464aa383641df49c2d7b4823c05658f",
		"host/native.sh":  "929be45069bff67a224d76933632b7930318fd462bad9ea0d1a6242b498a2abc",
		"hum":             "790485960db1f27cde7968464fcb75e8747eac5bbd54abbba053b5023006c8e2",
	}},
	{"v0.1.0-alpha.41", map[string]string{
		"AGENTS.md": "900053aee4d695273de37918d437a01fa43e768e240030b605b7fa70804d7f1f",
		"hum":       "402c9641f1b8e2350d2b14cec2b24054ab0d215ebc2a1954357a969561895174",
	}},
	{"v0.1.0-alpha.40", map[string]string{
		"AGENTS.md":                       "f88983c4dfd2b0fa5c4a3966f608089555f253d03717160e146ee6ad6f3b72db",
		"hum":                             "648aec6f4723ed1a94ffee1b72cf97dc4f0305bb20a377344f1431c0594a85ca",
		"native/preview/accounts_page.go": "0430f4158d7fec82aaa7e0eb2e32438e306cf9e0a778ba5904baa0c97c923e51",
		"native/preview/run.go":           "f2e7294a992ddf429aaa2151ca8756ee80a18eb03e148b7c05bb5e580711e59e",
		"native/preview/server.go":        "2cbcf7b4e8db2f012ce5860a9a29f482c88cabd70d2920f26a319f8d1deb53a4",
	}},
	{"v0.1.0-alpha.39", map[string]string{
		"AGENTS.md": "d017b1475573a516381132679c6c13dbef212cf8c2c16543e1e3d54fa5b6fbdd",
	}},
	{"v0.1.0-alpha.38", map[string]string{
		"AGENTS.md": "9db935d1849137725c548842c38bb831ad1c83788312d138959d5ad32d4de53c",
	}},
	{"v0.1.0-alpha.37", map[string]string{
		"AGENTS.md":             "ebcfea905c8ee262cb42bc5f5455ec5294cb52f436240c8494cc4a52889cd9dc",
		"hum":                   "ed50c01d520a67eb359e41b3c9625003e76940a13a6969a7fae3125b8263c909",
		"native/preview/run.go": "dae67f6d6ec1eea424aec14e9d7b8d776813dbc8d56afd5e8d9986ecd80dbf6a",
	}},
	{"v0.1.0-alpha.36", map[string]string{
		"AGENTS.md":             "feaec267e2d46dde412a1ec87d50c047659e852e8df5547a073de3aa217f0251",
		"hum":                   "424382b22af68ad1a601e6f40b159f4eec880c30e4fe7e7027f9bd860850a547",
		"native/preview/run.go": "3e1d79a29da0c51cf82035215002ee868c79943538fa852030aefc4cf7715c48",
	}},
}
