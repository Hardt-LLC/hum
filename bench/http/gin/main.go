package main

import (
	"log"
	"net/http"

	"github.com/gin-gonic/gin"
)

func main() {
	gin.SetMode(gin.ReleaseMode)
	router := gin.New()
	var count uint32
	router.GET("/api/count", func(c *gin.Context) { c.JSON(http.StatusOK, count) })
	log.Fatal(router.Run("0.0.0.0:4317"))
}
