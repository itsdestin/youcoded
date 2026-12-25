package com.youcoded.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.youcoded.app.R

/**
 * What covers the page until its first drawing, like brand.css / BrandLockup.tsx. No words: it is up for under a second.
 * Fixed brand colours: no theme is known yet.
 */

private val Outfit = FontFamily(
    Font(R.font.outfit_medium, FontWeight.Medium),
    Font(R.font.outfit_semibold, FontWeight.SemiBold),
)

// brand.css: --canvas, the name's ink and gradient, the tagline.
private val Canvas = Color(0xFFF4ECF8)
private val Ink = Color(0xFF21152C)
private val GradientFrom = Color(0xFF9D5BD0)
private val GradientTo = Color(0xFFD25AA0)
private val Tagline = Color(0xFF8A7B96)

@Composable
fun BrandLoadingScreen() {
    Box(
        Modifier
            .fillMaxSize()
            .background(Canvas)
            // brand.css .brand-surface: a pale glow at the top, a pink one bottom right, a purple one bottom left.
            .drawBehind {
                val w = size.width; val h = size.height
                drawRect(Brush.radialGradient(listOf(Color(0xFFFBF6FD), Color(0x00FBF6FD)), Offset(w * 0.5f, 0f), w * 0.75f))
                drawRect(Brush.radialGradient(listOf(Color(0x1AD25AA0), Color(0x00D25AA0)), Offset(w * 0.85f, h), w * 0.65f))
                drawRect(Brush.radialGradient(listOf(Color(0x1F9D5BD0), Color(0x009D5BD0)), Offset(w * 0.1f, h * 0.9f), w * 0.65f))
            },
        contentAlignment = Alignment.Center,
    ) {
        Column(Modifier.padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
            Wordmark()
        }
    }
}

/** BrandLockup.tsx's BrandWordmark with the tagline stacked: "youcoded", "you" in the purple-to-pink gradient. */
@Composable
private fun Wordmark() {
    Column(Modifier.semantics { contentDescription = "YouCoded" }, horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(brush = Brush.linearGradient(listOf(GradientFrom, GradientTo)))) { append("you") }
                append("coded")
            },
            color = Ink,
            style = TextStyle(fontFamily = Outfit, fontWeight = FontWeight.SemiBold, fontSize = 44.sp, letterSpacing = (-0.035).em),
        )
        Text(
            "open source everything",
            color = Tagline,
            modifier = Modifier.offset(y = (-4).dp),
            style = TextStyle(fontFamily = Outfit, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, letterSpacing = (-0.005).em),
        )
    }
}
