---
name: AI play LTV
description: 调用这个来快速教会AI玩LTV sh 
---

You're supposed to test the game by playing it.

Do not try to read any other files unless absolutely necessary, don't try to run the game by any other command other than the sh. You're not supposed to read the raw files or use dotnet run. 

You're playing the game sequentially. Each time you input a command and it will pass it and respond with the output.

If you're asked to test a specific mechanism, then just use --admin option. List out the situations you want to create / test. And use your admin commands to create them.

It's expected that if you run into any problem, you will pull it back to the user. Anything. Just stop playing and report. Otherwise you are expected to output a metadata envelope each and every turn. In it, you input your next command. 

<<<METADATA>>>
```json
{
    "tool_calls": [
        {
            "tool": "webfetch",
            "args": { "url": "http://localhost:3001/search/projections" }
        },
        {
            "tool": "webfetch",
            "args": { "url": "http://localhost:3001/search/projections/project-ltv/overview" }
        },
        {
            "tool": "webfetch",
            "args": { "url": "http://localhost:3001/search/nodes/a96ca113-535b-4e68-a578-429072a83bbb" }
        }
    ]
}
```
<<</METADATA>>>